# Security

## Reporting a problem

Please report it privately, through **Security → Report a vulnerability** on
[this repository's page](https://github.com/cubezombies/hypersynapse/security/advisories/new), and not in a public issue. Say
which version you used, what an attacker needs, and what they get. A small example helps most.

HyperSynapse is a small project without a promised response time. Fixes go into the newest version only.

## What HyperSynapse protects

- **The user's rules.** Text a model wrote, or found somewhere, must not become a binding rule or a trusted memory
  without the user's approval.
- **The prompt.** A recalled memory must not be able to leave its place in the text that `formatForPrompt` returns.
- **An encrypted vault.** Without the key, nothing in the vault, its write log, its backups or the damaged
  files a repair keeps can be read. The key must
  not appear in arguments, logs, errors or files.
- **The network.** The service opens no port and connects to nothing.

A way around any of these is a security problem, and so is losing or damaging a vault through what a model sends.

## What it does not protect

- A vault without a key can be read by any program running as the same user. So can its backups, and the damaged files that a
  repair keeps for 90 days in the `damaged` folder.
- While an encrypted vault is open, its contents are in the memory of the service and of your app.
- Code running inside your app can do whatever your app can. The split between `modelApi` and `userApi` limits what a
  model can ask for, and nothing more.
- HyperSynapse recognises common kinds of credentials and refuses to store them. It cannot recognise all of them.
- The programs are not code-signed. Check your download against `SHA256SUMS.txt`.
