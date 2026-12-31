// npm run backup: the whole database, schema and rows, as one .sql file in
// ~/Downloads, or the folder you name: npm run backup -- ~/Backups
// restore: wrangler d1 execute <db> --remote --file=<that file>
import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'

const DB = 'bmail'
const folder = process.argv[2] || join(homedir(), 'Downloads')
const file = join(folder, `${DB}-${new Date().toLocaleDateString('sv-SE')}.sql`)

// wrangler's own login, the one that can read d1, not a token from the shell
const env = { ...process.env }
delete env.CLOUDFLARE_API_TOKEN

execFileSync('npx', ['wrangler', 'd1', 'export', DB, '--remote', `--output=${file}`], { stdio: 'inherit', env })
console.log(`\nsaved ${file}`)
