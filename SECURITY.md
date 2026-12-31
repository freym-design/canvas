# Security

## Report a problem

Please report a security problem privately. Do not open a public issue or pull request for it.

- Use GitHub's private vulnerability reporting: the «Security» tab of this repository, then
  «Report a vulnerability».
- Or send an email to **hi@freym.design**, with «security» in the subject.

Tell us what you found, how to see it again, and what an attacker could do with it. We answer as soon
as we can and tell you what we will do. Please wait for the fix before you publish details. We name
you in the release notes if you want.

## What is in scope

- The code in this repository: the `freym` CLI, the local server, the canvas.
- The local server's boundaries are the most important part: it serves only `localhost` names, it
  refuses other `Host` headers, a write needs the canvas's own `Origin`, and a page node runs on its own
  files origin, apart from the canvas.

freym.design is not in this repository. You can report a problem there to the same address.

The agent sidebar starts the coding agent that you installed, with your rights and in your project. What the agent may
do is set in the agent (its permission mode). A way to start it, or to write to a board, from a page or from another
computer without your permission is a security problem: tell us.

## Supported versions

Only the newest release and the `main` branch get security fixes.
