# Working on this app

Read README.md for setup and the source map. This repo is independent of the
parent AssemblyAI project; do not modify the parent or copy its credentials.

- Use Node 24+. Run `npm run check`, `npm run build`, and `npm run format:check`.
- Write code and configuration for human readers: clear names, short comments,
  related settings grouped together, and enough whitespace to scan easily.
- Keep the repo a small sample app. Do not add a test suite or a separate docs folder.
- Preserve both voice providers. AssemblyAI is the default.
- Keep Eve compute disabled. Company tools read scoped sources; external writes
  require organizer approval. Do not connect real company sources to verify refactors.
- Verify Recall webhooks against raw bytes. Meeting and visual tokens must never
  approve work. Keep credentials and raw provider error bodies out of public errors.
- `src/setup.ts` generates internal keys. `src/start.ts` owns child processes and
  passes Eve only its permitted environment. Keep write credentials out of Eve.
- Temporary verification scripts belong outside the repo. Close their listeners
  and child processes when finished; do not leave development servers running.
