import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { GraphClient, cleanup, origin, workspace } from './identity-test-utils.mjs'

const ids = []
const password = 'Una frase extensa para probar notificaciones'
const register = 'mutation($email:String!,$password:String!){registerUser(email:$email,password:$password,displayName:"Prueba Notificaciones"){profile{id}}}'
const login = 'mutation($email:String!,$password:String!){login(email:$email,password:$password){profile{id}}}'
const list = 'query($size:Int,$cursor:String,$unread:Boolean){notifications(pageSize:$size,cursor:$cursor,unreadOnly:$unread){items{id type readAt} nextCursor} unreadNotificationCount notificationRules{type enabled version warningPercentage daysAhead}}'
const mark = 'mutation($id:ID!){markNotificationRead(id:$id){id readAt}}'
const update = 'mutation($input:UpdateNotificationRuleInput!){updateNotificationRule(input:$input){type enabled version warningPercentage}}'
async function data(client, query, variables) {
  const result = await client.request(query,variables)
  assert.equal(result.status,200); assert.ok(!result.body.errors,JSON.stringify(result.body.errors))
  return result.body.data
}
function cleanNotifications() {
  if (!ids.length) return
  assert.ok(ids.every(id => /^[a-f\d-]{36}$/.test(id)))
  const values = ids.map(id => `'${id}'::uuid`).join(',')
  execFileSync('docker',['--context','desktop-linux','compose','-f',resolve(workspace,'billetera-ms-usuarios/compose.dev.yaml'),'exec','-T','postgres-notificaciones','psql','-X','-U','app_notificaciones','-d','billetera_notificaciones','-v','ON_ERROR_STOP=1'],
    { input:`BEGIN; DELETE FROM eventos_procesados WHERE usuario_id IN (${values}); DELETE FROM preferencias_observadas WHERE usuario_id IN (${values}); DELETE FROM notificaciones WHERE usuario_id IN (${values}); DELETE FROM reglas_alerta WHERE usuario_id IN (${values}); COMMIT;`,stdio:['pipe','pipe','pipe'] })
}
let browser
try {
  const a = new GraphClient(), b = new GraphClient()
  const emails = [`notification-a-${randomUUID()}@example.test`,`notification-b-${randomUUID()}@example.test`]
  for (const [index,client] of [a,b].entries()) {
    const account = await data(client,register,{email:emails[index],password}); ids.push(account.registerUser.profile.id)
    await data(client,login,{email:emails[index],password})
  }
  let result = await data(a,list)
  assert.equal(result.unreadNotificationCount,'0'); assert.equal(result.notificationRules.length,3)
  assert.ok(result.notificationRules.every(rule => ['0','1'].includes(rule.version)))
  const seed = () => execFileSync('powershell',['-NoProfile','-ExecutionPolicy','Bypass','-File',resolve(workspace,'billetera-ms-notificaciones/scripts/seed-examples.ps1'),'-UserId',ids[0]],{stdio:['pipe','pipe','pipe']})
  seed(); seed()
  result = await data(a,list,{size:1})
  assert.equal(result.unreadNotificationCount,'2'); assert.equal(result.notifications.items.length,1)
  assert.ok(result.notifications.nextCursor)
  const second = await data(a,list,{size:1,cursor:result.notifications.nextCursor})
  assert.notEqual(second.notifications.items[0].id,result.notifications.items[0].id)
  const id = result.notifications.items[0].id
  const invalidFilter = await a.request(list,{cursor:result.notifications.nextCursor,unread:true})
  assert.equal(invalidFilter.body.errors[0].extensions.code,'BAD_USER_INPUT')
  const other = await data(b,list)
  assert.equal(other.unreadNotificationCount,'0'); assert.equal(other.notifications.items.length,0)
  const spoof = await fetch(origin+'/graphql',{method:'POST',headers:{'content-type':'application/json',origin,'x-billetera-request':'1',cookie:b.cookie,'x-user-id':ids[0],'x-correlation-id':randomUUID()},body:JSON.stringify({query:list})})
  assert.equal((await spoof.json()).data.unreadNotificationCount,'0')
  const foreign = await b.request(mark,{id}), absent = await b.request(mark,{id:randomUUID()})
  assert.equal(foreign.body.errors[0].extensions.code,'NOT_FOUND')
  assert.equal(foreign.body.errors[0].message,absent.body.errors[0].message)
  const firstRead = (await data(a,mark,{id})).markNotificationRead.readAt
  assert.equal((await data(a,mark,{id})).markNotificationRead.readAt,firstRead)
  assert.equal((await data(a,list)).unreadNotificationCount,'1')
  const currentRules = (await data(a,list)).notificationRules
  const input = {type:'PRESUPUESTO_UMBRAL',enabled:true,expectedVersion:currentRules.find(rule=>rule.type==='PRESUPUESTO_UMBRAL').version,warningPercentage:85}
  const savedVersion = (await data(a,update,{input})).updateNotificationRule.version
  assert.equal(savedVersion,(BigInt(input.expectedVersion)+1n).toString())
  const conflict = await a.request(update,{input}); assert.equal(conflict.body.errors[0].extensions.code,'CONFLICT')
  assert.equal((await data(a,update,{input:{...input,expectedVersion:savedVersion}})).updateNotificationRule.version,savedVersion)
  const require = createRequire(import.meta.url)
  let playwright
  try { playwright = createRequire(resolve(workspace,'billetera-frontend/package.json'))('playwright') }
  catch { playwright = require(resolve(workspace,'.tools/playwright-core/package')) }
  browser = await playwright.chromium.launch({channel:process.env.IDENTITY_BROWSER_CHANNEL || (process.platform === 'win32' ? 'msedge' : undefined),headless:true})
  const context = await browser.newContext({viewport:{width:1440,height:1000}})
  const page = await context.newPage(), errors = []
  page.on('pageerror',error => errors.push(error.message))
  await page.goto(origin)
  async function signIn(email) {
    await page.getByLabel('Correo electrónico').fill(email)
    await page.getByLabel('Contraseña').fill(password)
    await page.getByRole('button',{name:'Entrar',exact:true}).click()
    await page.getByRole('heading',{name:'Mi cuenta',exact:true}).waitFor()
    await page.getByRole('button',{name:'Actualizar notificaciones'}).waitFor()
    await page.getByRole('button',{name:'Actualizar notificaciones'}).isEnabled().then(async enabled=>{ if(!enabled) await page.waitForFunction(()=>[...document.querySelectorAll('button')].some(button=>button.textContent==='Actualizar notificaciones'&&!button.disabled)) })
  }
  await signIn(emails[0])
  await page.getByText('Sin leer: 1',{exact:true}).waitFor()
  assert.equal(await page.locator('[data-notification-id]').count(),2)
  await page.getByLabel('Solo no leídas').check()
  await page.getByRole('button',{name:'Marcar como leída',exact:true}).waitFor()
  await page.getByRole('button',{name:'Marcar como leída',exact:true}).click()
  await page.getByText('No tienes notificaciones sin leer.',{exact:true}).waitFor()
  await page.getByText('Sin leer: 0',{exact:true}).waitFor()
  await page.getByLabel('Solo no leídas').uncheck()
  await page.locator('[data-notification-id]').nth(1).waitFor()
  const budget = page.getByRole('form',{name:'Umbral de presupuesto',exact:true})
  await budget.getByLabel('Porcentaje del límite').fill('75')
  await budget.getByRole('button',{name:'Guardar regla',exact:true}).click()
  await page.getByText('Regla guardada.',{exact:true}).waitFor()
  await page.reload()
  await page.getByLabel('Porcentaje del límite').waitFor()
  assert.equal(await page.getByLabel('Porcentaje del límite').inputValue(),'75')
  const output = resolve(workspace,'test-artifacts/notifications'); await mkdir(output,{recursive:true})
  await page.screenshot({path:resolve(output,'desktop.png'),fullPage:true})
  await page.setViewportSize({width:390,height:844})
  await page.screenshot({path:resolve(output,'mobile.png'),fullPage:true})
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth))
  await page.getByRole('button',{name:'Cerrar sesión',exact:true}).click()
  await page.getByRole('heading',{name:'Iniciar sesión',exact:true}).waitFor()
  await signIn(emails[1])
  await page.getByText('Todavía no tienes notificaciones.',{exact:true}).waitFor()
  assert.equal(await page.locator('[data-notification-id]').count(),0)
  assert.equal(await page.getByLabel('Porcentaje del límite').inputValue(),'80')
  assert.deepEqual(errors,[])
  const oldCookie = a.cookie
  await data(a,'mutation{logout}')
  const revoked = await a.request(list,{}, {cookie:oldCookie})
  assert.equal(revoked.body.errors[0].extensions.code,'UNAUTHENTICATED')
  console.log('PASS HTTP + browser desktop/mobile: five operations, seeded JSON, pagination, first read, rules, owner isolation, spoofed header, revoked session and account switching')
} finally {
  await browser?.close()
  cleanNotifications()
  cleanup(ids)
}
