#!/usr/bin/env node
import { factoryCli } from './tools/factory.mjs'

const args = process.argv.slice(2)

try {
  process.exitCode = await factoryCli(process.cwd(), process.env.CREW_FACTORY_CHECKOUT, args)
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
