---
layout: home
title: Time-Provider — Time is a dependency
titleTemplate: false
hero:
  name: Time-Provider
  text: Time is a dependency.
  tagline: Solid clock. Own time. Better tests.
  image:
    light: /logo-with-line-light.svg
    dark: /logo-with-line-dark.svg
    alt: Time-Provider
  actions:
    - theme: brand
      text: NPM
      link: https://www.npmjs.com/package/@time-provider/core
    - theme: brand
      text: JSR
      link: https://jsr.io/@time-provider/core
    - theme: sponsor
      text: Open Playground
      link: /playground
    - theme: alt
      text: Read the Guide
      link: /guide/
    - theme: alt
      text: GitHub
      link: https://github.com/jaenyf/time-provider
features:
  - title: Tree-shakable
    link: guide/mental-model#two-entry-points-on-purpose
    details: Your deterministic code is not bundled in production.
  - title: Zero runtime dependencies
    link: guide/#zero-runtime-dependencies
    details: Core library ships nothing into your dependency tree and each plugin depends only on core and its own date library.
  - title: DI-friendly
    link: dependency-injection/
    details: Plain object scoped per call site. No process-wide patch, no restore/cleanup step.
  - title: Type-safe
    link: guide/#type-safe-end-to-end
    details: Fully typed from your 1st import to your favorite date library.
  - title: Deterministic timers
    link: guide/timers/
    details: Driven by the clock strategy, not the real event loop.
  - title: Bring your own date library
    link: plugins/
    details: Multiple adapters available (Temporal, Day.js, Luxon, Moment.js, native Date, etc.).
  - title: Timezone support for local time
    link: guide/timezones/
    details: You define what local is.
  - title: Four clock strategies
    link: guide/clock-strategies/
    details: System, Fixed, Manual, Sequential.
  - title: Extensible via addons
    link: addons/
    details: Composes extra facades onto a Time-Provider.
---

<HomeShowcase />
