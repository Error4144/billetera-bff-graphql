import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { GraphClient, cleanup, workspace } from './identity-test-utils.mjs'

const ids = [], client = new GraphClient()
const compose = resolve(workspace,'billetera-ms-usuarios/compose.dev.yaml')
const config = Object.fromEntries(readFileSync(resolve(workspace,'billetera-ms-usuarios/.env'),'utf8').split(/\r?\n/).filter(line=>/^[A-Z_]+=/.test(line)).map(line=>{const i=line.indexOf('=');return [line.slice(0,i),line.slice(i+1)]}))
async function request(query,variables) {
  const result = await client.request(query,variables)
  assert.equal(result.status,200);assert.ok(!result.body.errors,JSON.stringify(result.body.errors));return result.body.data
}
function rows() {
  assert.match(ids[0],/^[a-f\d-]{36}$/)
  const sql = `SELECT COALESCE(json_agg(e),'[]'::json) FROM (SELECT evento_id,tipo,publicado_en,correlacion_id,datos FROM outbox_eventos WHERE usuario_id='${ids[0]}'::uuid) e;`
  return JSON.parse(execFileSync('docker',['--context','desktop-linux','compose','-f',compose,'exec','-T','postgres','psql','-X','-tA','-U',config.POSTGRES_USER,'-d',config.POSTGRES_DB,'-v','ON_ERROR_STOP=1'],{input:sql,encoding:'utf8',stdio:['pipe','pipe','pipe']}))
}
try {
  const email = `kafka-live-${randomUUID()}@example.test`, password = 'Una frase extensa para verificar publicacion Kafka'
  const registration = await request('mutation($email:String!,$password:String!){registerUser(email:$email,password:$password,displayName:"Prueba Kafka"){profile{id}}}',{email,password})
  ids.push(registration.registerUser.profile.id)
  const login = await request('mutation($email:String!,$password:String!){login(email:$email,password:$password){preferences{version}}}',{email,password})
  await request('mutation($version:String!){updateUserPreferences(currency:"CLP",timeZone:"UTC",microExpenseMaximumAmount:"4000",microExpenseMinimumCount:3,expectedVersion:$version){version}}',{version:login.login.preferences.version})
  const deadline = Date.now()+30000
  let events
  do { events=rows(); if(events.length===2&&events.every(event=>event.publicado_en))break; await new Promise(resolve=>setTimeout(resolve,250)) } while(Date.now()<deadline)
  assert.equal(events.length,2);assert.ok(events.every(event=>event.publicado_en),'background publisher must acknowledge both rows')
  const topic = config.KAFKA_USUARIOS_TOPIC || 'billetera.usuarios.eventos.v1'
  let output
  try {
    output = execFileSync('docker',['--context','desktop-linux','compose','-f',compose,'exec','-T','kafka','/opt/kafka/bin/kafka-console-consumer.sh',
      '--bootstrap-server','kafka:9092','--topic',topic,'--from-beginning','--group','users-smoke-'+randomUUID(),
      '--consumer-property','enable.auto.commit=false','--timeout-ms','8000','--property','print.key=true','--property','key.separator=|'],
    {encoding:'utf8',stdio:['pipe','pipe','pipe'],timeout:25000})
  } catch(error) {
    // Console consumer exits 1 when its idle timeout expires; retain captured records.
    assert.ok(error.status===1 && String(error.stderr).includes('TimeoutException'),'unexpected Kafka consumer error')
    output=String(error.stdout)
  }
  const messages=output.split(/\r?\n/).filter(line=>line.startsWith(ids[0]+'|')).map(line=>JSON.parse(line.slice(ids[0].length+1)))
  for(const event of events) {
    const message=messages.find(item=>item.eventoId===event.evento_id)
    assert.ok(message,'missing real broker event '+event.tipo)
    assert.equal(message.tipo,event.tipo);assert.equal(message.correlacionId,event.correlacion_id)
    assert.equal(message.usuarioId,ids[0]);assert.equal(message.agregadoId,ids[0]);assert.deepEqual(message.datos,event.datos)
    const value=JSON.stringify(message);assert.ok(!value.includes(email)&&!value.includes(password)&&!value.includes('Prueba Kafka'))
  }
  console.log('PASS live GraphQL -> Usuarios -> committed outbox -> background worker -> Kafka: both original events and keys verified')
} finally { cleanup(ids) }
