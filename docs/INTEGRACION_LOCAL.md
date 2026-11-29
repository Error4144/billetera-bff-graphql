# Levantar frontend, BFF, Usuarios y Notificaciones

Actualizada el 29 de noviembre de 2026. No requiere copiar
la documentación ni las herramientas privadas del equipo donde se desarrolló.
Las funciones financieras y el asistente real todavía no se integran.

## Clones y herramientas

Los cuatro clones deben estar juntos y conservar estos nombres, porque el Compose
referencia sus directorios hermanos:

```text
workspace/
  billetera-ms-usuarios/
  billetera-bff-graphql/
  billetera-frontend/
  billetera-ms-notificaciones/
```

Los otros dos microservicios pueden estar presentes, pero no son necesarios para
este flujo. Se necesita Docker con contenedores Linux, Go 1.27.4 para los comandos
Go y Node >=22.12 para comprobaciones JavaScript. Los ejemplos están escritos para
PowerShell. Notificaciones necesita OpenSSL para generar sus certificados locales
(sirve Git for Windows). En este equipo el contexto Docker es desktop-linux: comprobarlo con
docker context ls y sustituir ese nombre si el equipo usa otro contexto.

Los scripts de Usuarios usan Go en PATH o el Go portable de ../.tools si existe.
Ese directorio portable no se versiona ni es obligatorio. Protoc y plugins solo
se necesitan al modificar el contrato; los stubs Go generados sí están en el repo.

## Preparar la base y la configuración

Desde billetera-ms-usuarios, si todavía no existe .env:

```powershell
Copy-Item .env.example .env
```

Editar el archivo local con estos valores. Reemplazar el marcador de contraseña
por un valor propio, no conservar la contraseña de ejemplo:

```dotenv
GRPC_PORT=50051
POSTGRES_HOST=127.0.0.1
POSTGRES_PORT=55431
POSTGRES_DB=billetera_usuarios
POSTGRES_USER=app_usuarios
POSTGRES_PASSWORD=<contraseña propia>
POSTGRES_SSLMODE=disable
KAFKA_BROKERS=kafka:9092
SESSION_TTL=24h
SESSION_IDLE_TIMEOUT=30m
```

Las rutas TLS de .env.example también pueden conservarse. Compose las sustituye
por sus rutas dentro de los contenedores. Kafka ya se levanta en la red interna
y Usuarios publica su outbox; Notificaciones consume esos eventos con inbox y
proyección de preferencias. La información financiera sigue pendiente.

Si el volumen ya existe, conservar la configuración correspondiente. Cambiar
POSTGRES_PASSWORD en .env no cambia automáticamente la contraseña del rol ya
creado en PostgreSQL. No borrar volúmenes para corregir esa diferencia.

```powershell
docker --context desktop-linux compose -f compose.dev.yaml up -d --wait postgres
./scripts/dev.ps1 -Action migrate
```

Las tres migraciones crean tablas, historial e índice de despacho. Repetir migrate verifica
checksum y no vuelve a aplicar una versión exitosa. Antes de apuntar a otra base
existente, inspeccionarla; los comandos no deben ejecutarse contra bases ajenas.

## Certificados y arranque

Solo si .local-certs no existe:

```powershell
./scripts/dev.ps1 -Action certs
```

El generador crea una CA local y certificados de servidor, BFF y salud; las hojas
duran siete días. No sobrescribe archivos existentes y no conserva la clave de la
CA. Para renovar, conservar el directorio anterior fuera de Git y generar un
nuevo conjunto, coordinando el reemplazo entre servidor y clientes. Los
certificados y .env se crean en cada equipo; no se incluyen en commits.

Antes del arranque conjunto, generar también los certificados independientes de
Notificaciones, solo si no existe su directorio .local-certs. Desde Usuarios:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File ../billetera-ms-notificaciones/scripts/dev-certs.ps1
```

El BFF monta un juego de certificados distinto para cada servicio. No mezclar sus
CAs ni cambiar los certificados de Usuarios. La base propia de Notificaciones se
crea en otro volumen y sus migraciones Flyway se aplican al arrancar. Este Compose
usa POSTGRES_PASSWORD también para el rol local de Notificaciones, en una base y
contenedor separados; no implica acceso cruzado entre servicios.

Si Maven en Docker falla por inspección HTTPS de la red, construir previamente
la imagen Notificaciones con la CA pública de build como indica su
[guía](../../billetera-ms-notificaciones/docs/ENTREGA_EQUIPO.md), y usar --no-build
para ese servicio. No desactivar TLS ni guardar esa CA como clave del servicio.

```powershell
docker --context desktop-linux compose -f compose.dev.yaml up -d --build --wait
docker --context desktop-linux compose -f compose.dev.yaml ps
```

Abrir **http://127.0.0.1:8080**. La interfaz permite crear una cuenta propia; no
hay credenciales precargadas. Frontend, BFF, Usuarios y las dos bases deben estar
healthy; Notificaciones debe permanecer running y responder sus operaciones:

| Servicio | Acceso |
| --- | --- |
| frontend | 127.0.0.1:8080; sirve la SPA y enruta /graphql. |
| bff | HTTP 3000 solo dentro de Docker. |
| ms-usuarios | gRPC TLS mutuo en 127.0.0.1:50051 y red interna. |
| postgres | 127.0.0.1:55431 y puerto 5432 dentro de Docker. |
| ms-notificaciones | gRPC mTLS en ms-notificaciones:50053, solo red interna. |
| postgres-notificaciones | PostgreSQL propio, solo red interna. |
| kafka | kafka:9092 interno, volumen persistente; sin puerto publicado al host. |
| kafka-init | Crea el tópico de Usuarios con tres particiones y termina con código 0. |

El navegador conserva una cookie HttpOnly/SameSite=Lax. La excepción sin Secure es
solo para HTTP local. BFF_PUBLIC_ORIGIN debe coincidir exactamente con el origen
del navegador; aquí PUBLIC_ORIGIN usa por defecto http://127.0.0.1:8080. Si se cambia
FRONTEND_PORT o se usa localhost en vez de 127.0.0.1, configurar PUBLIC_ORIGIN
con el mismo origen y recrear el BFF. No aplicar la excepción HTTP a otros hosts.

Para detener y conservar datos:

```powershell
docker --context desktop-linux compose -f compose.dev.yaml stop
```

## Pruebas propias y conjuntas

Desde Usuarios, crear una vez la base de test con el rol real de .env:

```powershell
docker --context desktop-linux compose -f compose.dev.yaml exec -T postgres createdb -U app_usuarios billetera_usuarios_test
./scripts/dev.ps1 -Action test-docker
./scripts/dev.ps1 -Action grpc-check-docker
```

Si billetera_usuarios_test ya existe, omitir createdb. Go usa esquemas temporales
y no limpia tablas de desarrollo. grpc-check-docker comprueba salud y validaciones
sin crear cuentas. En Windows de este equipo hubo una diferencia en el certificado
recibido por clientes gRPC directos; las pruebas dentro de Linux Docker pasaron
con validación TLS completa. No se desactiva la verificación de certificados.

Desde el BFF, con el entorno conjunto levantado:

```powershell
npm ci
npm run typecheck
npm run build
npm test
node scripts/integration/test-identity.mjs
```

La última prueba solo requiere Node y acceso local a Docker para su limpieza.
Comprueba registro, login, perfil, preferencias, precisión, aislamiento, conflictos,
CSRF y logout. Crea cuentas temporales propias y elimina únicamente sus IDs. El
helper obtiene rol/base del .env de Usuarios sin imprimir credenciales.

Para la prueba de navegador, instalar las dependencias del frontend con npm ci.
En Windows se usa Edge instalado; en otros sistemas, instalar Chromium con
npx playwright install chromium desde el frontend. Se puede elegir otro canal
instalado mediante IDENTITY_BROWSER_CHANNEL.

Desde BFF:

```powershell
node scripts/integration/test-identity-browser.mjs
```

La prueba busca Playwright en las dependencias del frontend. El fallback
../.tools/playwright-core/package solo corresponde a la instalación portable usada
durante el desarrollo. Se comprueban formularios, persistencia al recargar, cookie,
escritorio/móvil y revocación. Sus capturas se guardan en workspace/test-artifacts.

## Contratos y continuación

Usuarios es dueño del .proto de proto/billetera/usuarios/v1/usuarios.proto. El BFF
incluye una copia idéntica para construir independientemente. Cambiar ambos al
versionarlo y regenerar Go. El esquema GraphQL actual combina src/auth.schema.ts
y contracts/notificaciones.graphql, cargado al arrancar. Notificaciones es dueño
de su .proto; el BFF mantiene una copia idéntica.

## Probar Notificaciones con ejemplos

Las cuentas nuevas tienen bandeja vacía y tres reglas activas por defecto. No se
insertan avisos automáticamente. Para mostrar datos sin Transacciones, crear una
cuenta de prueba y obtener su UUID en la respuesta GraphQL de login/registro o
viewer. Desde Notificaciones:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/seed-examples.ps1 -UserId <UUID-de-la-cuenta-de-prueba>
```

El script usa el Compose conjunto de Usuarios, copia ambos JSON a target, adapta
únicamente el propietario y los importa con reloj fijo del ejemplo. Son avisos
históricos de demostración del 28 de noviembre, no datos financieros en vivo.
Repetir el comando no duplica los avisos de la misma cuenta con esas reglas.
Si cambiaron las reglas, los candidatos pueden variar o no insertarse. Nunca
ejecutarlo contra cuentas o bases de producción.

En el navegador: Actualizar notificaciones, filtrar Solo no leídas, marcar como
leída y editar las tres reglas. Las reglas modificadas se conservan al recargar;
no cambian referencias históricas ni generan movimientos financieros.

Desde BFF, con Edge/Playwright configurado como arriba:

```powershell
node scripts/integration/test-notifications.mjs
```

Comprueba HTTP y navegador escritorio/móvil, cinco operaciones, paginación,
primera lectura, regla/default/no-op/conflicto, sesión revocada, cabecera de
identidad falsa y cambio entre dos cuentas sin mezclar datos. Crea cuentas propias,
carga ejemplos y elimina solo sus avisos/reglas/usuarios al terminar. Las capturas
quedan en workspace/test-artifacts/notifications. No prueba Kafka ni Transacciones.

Consentimiento IA, contrato/consumo de observaciones financieras, lectores internos de otros
servicios y módulos financieros siguen pendientes. Las funciones futuras están
separadas en las guías de entrega de cada repositorio. Consultar también el
[aviso de dependencia del BFF](DEPENDENCIAS.md).

El [publicador de Usuarios](../../billetera-ms-usuarios/docs/PUBLICACION_KAFKA.md)
ya está implementado. Para comprobar el worker del servidor, desde BFF:

```powershell
node scripts/integration/test-users-kafka.mjs
```

Registra una cuenta temporal por GraphQL, modifica preferencias, espera las dos
confirmaciones de la outbox y lee los eventos reales mediante un consumidor de
verificación separado. Limpia solo su cuenta; los eventos ya publicados permanecen
en Kafka como hechos históricos sin correo, nombre ni credenciales. No actualiza
offsets de los futuros grupos de Notificaciones o Transacciones.

El consumidor de Usuarios en Notificaciones ya está activo. Desde BFF:

```powershell
node scripts/integration/test-users-notifications-events.mjs
```

Comprueba registro/defaults y máxima versión de preferencias por el recorrido
GraphQL → Usuarios → outbox → Kafka → Notificaciones. Para su cuenta temporal
publica reenvíos, versiones atrasadas y un mensaje inválido, y comprueba que las
reglas personalizadas se conserven y la partición continúe. Limpia solo sus filas;
los hechos ya publicados permanecen en Kafka. Ver
[consumo y pruebas aisladas](../../billetera-ms-notificaciones/docs/CONSUMO_USUARIOS.md).
