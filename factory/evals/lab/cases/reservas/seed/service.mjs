// One shared stock per inventory. The transport maps the response to HTTP.
export function createInventory(stock) {
  return function reserve({ tenant, key, quantity }) {
    if (!tenant || !key || quantity <= 0) return { status: 400 }
    if (quantity > stock) return { status: 422 }
    stock -= quantity
    return { status: 201, remaining: stock }
  }
}
