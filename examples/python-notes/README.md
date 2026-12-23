# python-notes

A small notes app with an encrypted HyperSynapse vault, in one file. It shows how to keep the vault's key behind a password,
what the user writes and what a model writes, and how a lesson earns its place in the prompt.

You need Python 3.10 or later and the service, built once from the repository's folder:

```sh
npm install
npm run build:service
```

Then:

```sh
cd examples/python-notes
python notes.py add "The boiler code is 4711 blue"
python notes.py ask boiler
python notes.py learn
```

It asks for a password; the first one you type becomes the password. The notes go to `notes-data` in the current folder.
`ask` prints the text an app would put into its model's prompt. There is no model in this example.
