---
key: greeter
title: Greeter 1.0
summary: A small greeting tool, from the first command to a release.
priority: 10
phases: [build, polish, ship]
---

A sample plan: about a dozen tasks in every state, made by lk demo.

```lanekit
task: parse-args
title: Read the name from the command line
phase: build
paths: [src/args.mjs]
exit: node --test passes with a name given and with none

task: greet-core
title: Build the greeting in one function
phase: build
paths: [src/greet.mjs]
exit: greet() returns the greeting

task: name-file
title: Read names from a file, one per line
phase: build
depends: [parse-args]
paths: [src/names.mjs]
exit: a file of three names gives three greetings

task: old-api
title: Keep the first draft of the interface
phase: build
paths: [src/legacy/]
exit: the draft still runs

task: shout-flag
title: Add --shout for capital letters
phase: build
depends: [greet-core]
paths: [src/shout.mjs]
exit: --shout prints the greeting in capitals

task: locale
title: Greet in the language of the machine
phase: polish
depends: [greet-core]
paths: [src/locale/]
exit: a greeting in three languages

task: colour
title: Colour the greeting
phase: polish
depends: [greet-core]
paths: [src/colour.mjs]
exit: the greeting is coloured on a terminal and plain in a pipe

task: help-text
title: Print usage with --help
phase: polish
depends: [parse-args]
paths: [src/help.mjs]
exit: --help lists every flag

task: config-file
title: Read defaults from a config file
phase: polish
depends: [name-file]
paths: [src/config.mjs]
exit: a default name from the config file is used

task: smoke-test
title: Run the tool end to end
phase: polish
depends: [shout-flag]
paths: [test/smoke.test.mjs]
exit: the smoke test passes

task: package
title: Package the tool for release
phase: ship
depends: [shout-flag, locale]
paths: [package.json]
exit: the package installs and runs

task: release-notes
title: Write the release notes
phase: ship
depends: [package]
paths: [CHANGELOG.md]
exit: the notes list every change

question: licence
title: Which licence does the greeter carry?
phase: ship
waits_on: user
options: [mit=MIT, apache=Apache 2.0]
recommended: mit
```
