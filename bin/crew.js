#!/usr/bin/env node
import { readFileSync } from 'node:fs'

const args = process.argv.slice(2)
const help = [
  'Crew Factory',
  '',
  'Uso: crew [opción]',
  '  -h, --help     Mostrar esta ayuda',
  '  -v, --version  Mostrar la versión',
].join('\n')

if (args.length === 0 || (args.length === 1 && ['-h', '--help'].includes(args[0]))) {
  console.log(help)
} else if (args.length === 1 && ['-v', '--version'].includes(args[0])) {
  const manifest = new URL('../package.json', import.meta.url)
  console.log(JSON.parse(readFileSync(manifest, 'utf8')).version)
} else {
  console.error('Comando desconocido. Consultá crew --help.')
  process.exitCode = 1
}
