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
      action: 'Probá un traspaso con objetivo, SHA, archivos y pruebas pendientes. Referenciá los logs por ruta y cargá los fragmentos necesarios al investigar un fallo.',
      check: 'Compará la entrada inicial y el pico con el mismo modelo, tarea y controles.'
    }
  }
  const size = Math.round(group.bytes / 1024)
  const evidence = 'Llamadas con ' + name + ' y salida de al menos 16 KiB: ' + group.calls + ' · ' + size + ' KiB en total.'
  let action
  switch (name) {
    case 'varios comandos':
      action = 'Separá los comandos de exploración. Primero listá las rutas relevantes con rg --files <módulo>. Después consultá un símbolo con rg -n -C 2 -- <símbolo> <archivo>. Medí cada salida por separado para localizar la más pesada.'
      break
    case 'git diff':
    case 'git show':
      action = 'Para ubicar cambios, empezá con ' + name + ' --stat <revisión>. Después usá ' + name + ' <revisión> -- <archivo> por archivo. Conservá el rango original y cubrí todos los archivos en la revisión.'
      break
    case 'gh pr diff':
      action = 'Listá los archivos con gh pr diff <PR> --name-only. Guardá el diff completo una vez y revisalo por archivo, evitando pedirlo entero en cada paso.'
      break
    case 'Read':
      action = 'Localizá el símbolo con Grep y usá Read con offset en la primera línea relevante y limit=80. Ampliá el rango si la función continúa.'
      break
    case 'cat':
    case 'sed':
      action = 'Para explorar código, ubicá el símbolo con rg -n -- <símbolo> <archivo>. Leé el bloque con sed -n \'80,120p\' <archivo>, ajustando las líneas al resultado. Leé completas las instrucciones obligatorias.'
      break
    case 'Grep':
    case 'rg':
    case 'grep':
    case 'ls':
    case 'find':
      action = 'Limitá la búsqueda al módulo afectado. Listá rutas con rg --files <módulo> y pedí coincidencias con rg -n -C 2 -- <símbolo> <archivo>.'
      break
    case 'git log':
      action = 'Empezá con git log -10 --oneline -- <archivo>. Abrí el cambio relevante con git show <SHA> -- <archivo>.'
      break
    default:
      action = 'Guardá la salida completa en un log privado, preservá el código de salida y traé las últimas 30 líneas. Para fallos, extraé el primer error con 5 líneas de contexto.'
  }
  return {evidence, action, check:'Compará los KiB acumulados de estas llamadas y el pico de entrada en otra ejecución equivalente. Verificá la misma cobertura y resultado.'}
}
