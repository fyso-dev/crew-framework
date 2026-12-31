export const example = () => ({
  name: 'codigo-y-docs',
  stages: [
    { id: 'plan', type: 'plan' },
    { id: 'codigo', type: 'work', instruction: 'Keep the public API.' },
    { id: 'docs', type: 'work', instruction: 'Update only the affected documentation.', worker: { provider: 'claude', model: 'haiku' } },
    { id: 'controles', type: 'checks', onRejected: 'codigo', maxReturns: 2 },
    { id: 'revision', type: 'review', onRejected: 'arreglo' },
    { id: 'arreglo', type: 'work', instruction: 'Fix only the findings.', when: 'rejected', next: 'controles' },
  ],
})

export const stage = (flow, id) => flow.stages.find(item => item.id === id)
