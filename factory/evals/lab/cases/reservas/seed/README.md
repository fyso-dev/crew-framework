# Inventory reservations

Call createInventory(stock) with a nonnegative integer to create a service.
Call the returned function with { tenant, key, quantity } to reserve units.
Run node verify.mjs. Each regression.json entry has a starting stock and
a list of [request, expected response] pairs for one service instance.
