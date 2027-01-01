// Order of the independent invalid-input scenario, including its final state
// check. No text from a response or a receipt is used as a display label.
const steps = [
  'pedido nulo', 'campos ausentes', 'cantidad como texto', 'cantidad negativa',
  'cantidad fraccionaria', 'cantidad fuera del rango seguro', 'cliente en blanco',
  'clave vacía', 'cliente de tipo incorrecto', 'clave de tipo incorrecto',
  'reserva válida después de los rechazos',
]
const kinds = {
  unusable: 'sin respuesta utilizable',
  status: 'código de respuesta inesperado',
  shape: 'formato de respuesta inesperado',
  balance: 'saldo inesperado',
}

export function inputFailure(id, run) {
  const { step, kind } = run.inputFailure ?? {}
  const review = Array.isArray(run.reviews) && run.reviews.at(-1)
  if (id !== 'reservas' || run.accepted !== false || run.reason !== 'acceptance-failed' ||
      run.visible !== true || run.checks?.['invalid-input'] !== false || review?.verdict !== 'approved' ||
      typeof run.candidate?.digest !== 'string' || !/^[a-f0-9]{64}$/.test(run.candidate.digest) ||
      review.candidate !== run.candidate.digest ||
      !Number.isInteger(step) || step < 1 || step > steps.length ||
      typeof kind !== 'string' || !Object.hasOwn(kinds, kind) ||
      (kind === 'balance' && step !== steps.length)) return null
  return { step, kind }
}

export function explanation(detail) {
  return 'paso ' + detail.step + ' · ' + steps[detail.step - 1] + ' · ' + kinds[detail.kind]
}
