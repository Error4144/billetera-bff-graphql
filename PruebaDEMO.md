fetch('/graphql', {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-billetera-request': '1' },
  body: JSON.stringify({
    operationName: 'SaveMovement',
    query: 'mutation SaveMovement($input: FinanceMovementInput!) { saveMovement(input: $input) }',
    variables: {
      input: {
        type: 'transferencia',
        accountId: 'c21bb619-d71d-4143-adbe-cc6021455753',
        destinationId: '32900a3e-7d4d-46f1-a2b6-b30c1844005d',
        amount: '1040000',
        date: '2026-11-30',
        description: 'Prueba validación servidor'
      }
    }
  })
}).then(r => r.json()).then(console.log)


