# Integración de Notificaciones

Implementada el 29 de noviembre de 2026. El BFF ya expone las cinco operaciones
del [SDL](../contracts/notificaciones.graphql) y llama al servidor Java mediante
el [contrato gRPC](../proto/billetera/notificaciones/v1/notificaciones.proto).
Notificaciones es dueño del .proto; sincronizar ambas copias al cambiarlo.

notifications, unreadNotificationCount, notificationRules, markNotificationRead y
updateNotificationRule requieren sesión válida. El BFF invoca ValidateSession
en Usuarios, toma session.userId y construye x-user-id y x-correlation-id en el
servidor. Ignora cabeceras de identidad del navegador. El token permanece en la
cookie HttpOnly y en el canal de Usuarios; no llega a Notificaciones ni al JSON.

src/notifications.gateway.ts configura mTLS con GRPC_NOTIFICACIONES_TLS_CA_FILE,
GRPC_NOTIFICACIONES_TLS_CERT_FILE y GRPC_NOTIFICACIONES_TLS_KEY_FILE. Son rutas
independientes de las de Usuarios. El cliente presenta URI SAN exacta
spiffe://billetera/bff-graphql. El Compose monta ambos juegos de confianza.
El BFF no consulta bases de datos ni desactiva TLS.

src/notifications.schema.ts conserva versiones y conteos como cadenas int64;
expectedVersion admite "0" para defaults sin fila. Rechaza parámetros ajenos al
tipo y conserva límites RN-11. ReadAt y updatedAt virtuales se exponen como null;
el cursor vacío de gRPC se transforma a null. NOT_FOUND cubre IDs inexistentes y
ajenos sin distinguirlos; ABORTED se traduce a CONFLICT y los errores internos
no muestran SQL ni detalles privados.

La bandeja y reglas ya están conectadas al frontend en modo integration. Una
cuenta nueva tiene bandeja vacía. La [guía conjunta](INTEGRACION_LOCAL.md) explica
la carga manual de ejemplos históricos. scripts/integration/test-notifications.mjs
crea dos cuentas propias, prueba HTTP/navegador y elimina solo sus datos al terminar.

Se verificaron cabecera falsa, aislamiento, primera lectura, cursor/filtro,
reglas/default/no-op/conflicto, sesión revocada y cambio de cuenta en escritorio
y móvil. Los ejemplos no representan eventos Kafka.

La outbox de Usuarios ya se publica y Notificaciones ya la consume con inbox y
máxima versión de preferencias. Pendiente: observaciones/revisiones y productor financiero. La
[semántica financiera](../../billetera-ms-notificaciones/docs/CONTRATO_MINIMO.md)
sigue siendo candidata hasta acordarla con Transacciones. La sesión y las
operaciones síncronas no sustituyen esa integración asíncrona.
