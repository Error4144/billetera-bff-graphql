import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { GraphClient, cleanup, workspace } from './identity-test-utils.mjs'

const ids=[],client=new GraphClient(),compose=resolve(workspace,'billetera-ms-usuarios/compose.dev.yaml')
const config=Object.fromEntries(readFileSync(resolve(workspace,'billetera-ms-usuarios/.env'),'utf8').split(/\r?\n/).filter(line=>/^[A-Z_]+=/.test(line)).map(line=>{const i=line.indexOf('=');return [line.slice(0,i),line.slice(i+1)]}))
function sql(service,user,database,query){
  return execFileSync('docker',['--context','desktop-linux','compose','-f',compose,'exec','-T',service,'psql','-X','-tA','-U',user,'-d',database,'-v','ON_ERROR_STOP=1'],{input:query,encoding:'utf8',stdio:['pipe','pipe','pipe']}).trim()
}
const notifications=query=>sql('postgres-notificaciones','app_notificaciones','billetera_notificaciones',query)
const users=query=>sql('postgres',config.POSTGRES_USER,config.POSTGRES_DB,query)
async function request(query,variables){const result=await client.request(query,variables);assert.equal(result.status,200);assert.ok(!result.body.errors,JSON.stringify(result.body.errors));return result.body.data}
async function wait(message,condition){const deadline=Date.now()+30000;while(Date.now()<deadline){if(condition())return;await new Promise(resolve=>setTimeout(resolve,200))}assert.fail(message)}
const projection=id=>notifications(`SELECT COALESCE((SELECT version_minima::text FROM preferencias_observadas WHERE usuario_id='${id}'::uuid),'0');`)
try{
  const email=`inbox-live-${randomUUID()}@example.test`,password='Una frase extensa para verificar inbox de usuarios'
  const registered=await request('mutation($email:String!,$password:String!){registerUser(email:$email,password:$password,displayName:"Prueba Inbox"){profile{id}}}',{email,password})
  const owner=registered.registerUser.profile.id;ids.push(owner);assert.match(owner,/^[a-f\d-]{36}$/)
  await request('mutation($email:String!,$password:String!){login(email:$email,password:$password){profile{id}}}',{email,password})
  await wait('Registration not consumed',()=>projection(owner)==='1')
  const rules=await request('query{notificationRules{type enabled version warningPercentage} unreadNotificationCount}')
  assert.equal(rules.unreadNotificationCount,'0');assert.ok(rules.notificationRules.every(rule=>rule.version==='1'))
  await request('mutation{updateNotificationRule(input:{type:PRESUPUESTO_UMBRAL,enabled:false,expectedVersion:"1",warningPercentage:35}){version}}')
  for(const [version,zone] of [['1','UTC'],['2','America/Santiago']]){
    await request('mutation($version:String!,$zone:String!){updateUserPreferences(currency:"CLP",timeZone:$zone,microExpenseMaximumAmount:"4000",microExpenseMinimumCount:3,expectedVersion:$version){version}}',{version,zone})
  }
  await wait('Latest preference version not projected',()=>projection(owner)==='3')
  const events=JSON.parse(users(`SELECT json_agg(e) FROM (SELECT evento_id AS "eventoId",tipo,version_esquema AS "versionEsquema",ocurrido_en AS "ocurridoEn",usuario_id AS "usuarioId",agregado_tipo AS "agregadoTipo",agregado_id AS "agregadoId",correlacion_id AS "correlacionId",datos FROM outbox_eventos WHERE usuario_id='${owner}'::uuid ORDER BY ocurrido_en) e;`))
  assert.equal(events.length,3)
  const registration=events.find(event=>event.tipo==='UsuarioRegistrado'),older=events.find(event=>event.datos.versionPreferencias==='2')
  const stale={...older,eventoId:randomUUID()},marker={...older,eventoId:randomUUID()}
  const topic=config.KAFKA_USUARIOS_TOPIC||'billetera.usuarios.eventos.v1'
  const records=[registration,older,stale,'invalid private@example.test',marker]
  const input=records.map(value=>owner+'|'+(typeof value==='string'?value:JSON.stringify(value))).join('\n')+'\n'
  execFileSync('docker',['--context','desktop-linux','compose','-f',compose,'exec','-T','kafka','/opt/kafka/bin/kafka-console-producer.sh','--bootstrap-server','kafka:9092','--topic',topic,'--property','parse.key=true','--property','key.separator=|'],{input,stdio:['pipe','pipe','pipe']})
  await wait('Consumer did not advance beyond invalid record',()=>notifications(`SELECT count(*) FROM eventos_procesados WHERE evento_id='${marker.eventoId}'::uuid;`)==='1')
  assert.equal(projection(owner),'3')
  assert.equal(notifications(`SELECT count(*) FROM eventos_procesados WHERE usuario_id='${owner}'::uuid;`),'5')
  const hash=createHash('sha256').update(owner).digest('hex')
  assert.equal(notifications(`SELECT count(*) FROM eventos_rechazados WHERE clave_sha256='${hash}';`),'1')
  const result=await request('query{notificationRules{type enabled version warningPercentage} unreadNotificationCount}')
  const budget=result.notificationRules.find(rule=>rule.type==='PRESUPUESTO_UMBRAL')
  assert.deepEqual(budget,{type:'PRESUPUESTO_UMBRAL',enabled:false,version:'2',warningPercentage:35})
  assert.equal(result.unreadNotificationCount,'0')
  console.log('PASS live GraphQL -> Users outbox -> Kafka -> Notifications inbox/defaults/preferences: duplicate, stale, malformed and customized rule verified')
}finally{
  if(ids.length){
    const values=ids.map(id=>`'${id}'::uuid`).join(','),hashes=ids.map(id=>`'${createHash('sha256').update(id).digest('hex')}'`).join(',')
    notifications(`BEGIN;DELETE FROM eventos_rechazados WHERE clave_sha256 IN (${hashes});DELETE FROM eventos_procesados WHERE usuario_id IN (${values});DELETE FROM preferencias_observadas WHERE usuario_id IN (${values});DELETE FROM notificaciones WHERE usuario_id IN (${values});DELETE FROM reglas_alerta WHERE usuario_id IN (${values});COMMIT;`)
  }
  cleanup(ids)
}
