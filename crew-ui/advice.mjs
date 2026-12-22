// Keep command arguments, file names and tool output out of shared reports.
export function operation(event) {
  if (event.action === 'Read') return 'Read'
  if (event.action === 'Grep') return 'Grep'
  if (!['Bash','exec','exec_command'].includes(event.action)) return 'otra herramienta'
  let command = event.input
  try {
    const data = JSON.parse(command)
    command = data.command ?? data.cmd ?? ''
  } catch { /* A truncated preview may contain only the start of a command. */ }
  const matches = /\b(git diff|git show|git log|gh pr diff|cat|sed|rg|grep|tail|find|ls)\b/g
  const commands = new Set(String(command).match(matches))
  if (commands.size > 1) return 'varios comandos'
  return [...commands][0] ?? 'terminal'
}

export function recommend(session) {
  const [name, group] = Object.entries(session.largeResults ?? {}).sort((a,b) => b[1].bytes-a[1].bytes)[0] ?? []
  if (!group) {
    const first = session.usage.firstObservedInput.toLocaleString('es-AR')
    return {
      evidence: 'Entrada inicial de ' + first + ' tokens. Sin resultados individuales de 16 KiB o más entre las llamadas exitosas medidas.',
      action: 'Prueba un traspaso con objetivo, SHA, archivos y pruebas pendientes. Referencia los logs por ruta y carga los fragmentos necesarios al investigar un fallo.',
      check: 'Compara la entrada inicial y el pico con el mismo modelo, tarea y controles.'
    }
  }
  const size = Math.round(group.bytes / 1024)
  const evidence = 'Llamadas con ' + name + ' y salida de al menos 16 KiB: ' + group.calls + ' · ' + size + ' KiB en total.'
  let action
  switch (name) {
    case 'varios comandos':
      action = 'Separa los comandos de exploración. Primero lista las rutas relevantes con rg --files <módulo>. Después consulta un símbolo con rg -n -C 2 -- <símbolo> <archivo>. Mide cada salida por separado para localizar la más pesada.'
      break
    case 'git diff':
    case 'git show':
      action = 'Para ubicar cambios, empieza con ' + name + ' --stat <revisión>. Después usa ' + name + ' <revisión> -- <archivo> por archivo. Conserva el rango original y cubre todos los archivos en la revisión.'
      break
    case 'gh pr diff':
      action = 'Lista los archivos con gh pr diff <PR> --name-only. Guarda el diff completo una vez y revísalo por archivo, evitando pedirlo entero en cada paso.'
      break
    case 'Read':
      action = 'Localiza el símbolo con Grep y usa Read con offset en la primera línea relevante y limit=80. Amplía el rango si la función continúa.'
      break
    case 'cat':
    case 'sed':
      action = 'Para explorar código, ubica el símbolo con rg -n -- <símbolo> <archivo>. Lee el bloque con sed -n \'80,120p\' <archivo>, ajustando las líneas al resultado. Lee completas las instrucciones obligatorias.'
      break
    case 'Grep':
    case 'rg':
    case 'grep':
    case 'ls':
    case 'find':
      action = 'Limita la búsqueda al módulo afectado. Lista rutas con rg --files <módulo> y pide coincidencias con rg -n -C 2 -- <símbolo> <archivo>.'
      break
    case 'git log':
      action = 'Empieza con git log -10 --oneline -- <archivo>. Abre el cambio relevante con git show <SHA> -- <archivo>.'
      break
    default:
      action = 'Guarda la salida completa en un log privado, preserva el código de salida y trae las últimas 30 líneas. Para fallos, extrae el primer error con 5 líneas de contexto.'
  }
  return {evidence, action, check:'Compara los KiB acumulados de estas llamadas y el pico de entrada en otra ejecución equivalente. Verifica la misma cobertura y resultado.'}
}
