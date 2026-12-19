// Copies the hand-written browser bundle next to the compiled host plugin.
// The client is plain ESM-free IIFE JS registered through __ModuleLoader__.
import { copyFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
mkdirSync(path.join(root, 'dist'), { recursive: true })
copyFileSync(path.join(root, 'src', 'client.js'), path.join(root, 'dist', 'client.js'))
