# example-nextjs

## 0.5.41

### Patch Changes

- Updated dependencies [1616131]
  - awaitly@7.9.0

## 0.5.40

### Patch Changes

- Updated dependencies [8139f38]
  - awaitly@7.8.0

## 0.5.39

### Patch Changes

- Updated dependencies [53be8ad]
  - awaitly@7.7.0

## 0.5.38

### Patch Changes

- Updated dependencies [157dedb]
  - awaitly@7.6.0

## 0.5.37

### Patch Changes

- Updated dependencies [3fa7d2e]
  - awaitly@7.5.2

## 0.5.36

### Patch Changes

- Updated dependencies [f8267f6]
  - awaitly@7.5.1

## 0.5.35

### Patch Changes

- Updated dependencies [e640d21]
  - awaitly@7.5.0

## 0.5.34

### Patch Changes

- Updated dependencies [c41edaa]
  - awaitly@7.4.0

## 0.5.33

### Patch Changes

- Updated dependencies [ed057ea]
  - awaitly@7.3.0

## 0.5.32

### Patch Changes

- Updated dependencies [69d0f90]
- Updated dependencies [41189c0]
  - awaitly@7.2.0

## 0.5.31

### Patch Changes

- Updated dependencies [f645097]
  - awaitly@7.1.1

## 0.5.30

### Patch Changes

- Updated dependencies [1d11d81]
  - awaitly@7.1.0

## 0.5.29

### Patch Changes

- Updated dependencies [7c58239]
- Updated dependencies [f68d549]
  - awaitly@7.0.0

## 0.5.28

### Patch Changes

- Updated dependencies [9bc63bf]
  - awaitly@6.2.0

## 0.5.27

### Patch Changes

- Updated dependencies [8f6e419]
  - awaitly@6.1.0

## 0.5.26

### Patch Changes

- Updated dependencies [3d332a8]
- Updated dependencies [7e8fdfd]
- Updated dependencies [7e8fdfd]
  - awaitly@6.0.0

## 0.5.25

### Patch Changes

- Updated dependencies [94bef4c]
  - awaitly@5.0.0

## 0.5.24

### Patch Changes

- Updated dependencies [7d25be3]
  - awaitly@4.5.1

## 0.5.23

### Patch Changes

- Updated dependencies [de708b1]
  - awaitly@4.5.0

## 0.5.22

### Patch Changes

- Updated dependencies [2655501]
  - awaitly@4.4.0

## 0.5.21

### Patch Changes

- Updated dependencies [8295850]
  - awaitly@4.3.0

## 0.5.20

### Patch Changes

- Updated dependencies [a2c8cf1]
  - awaitly@4.2.0

## 0.5.19

### Patch Changes

- Updated dependencies [35721d1]
  - awaitly@4.1.0

## 0.5.18

### Patch Changes

- Updated dependencies [75a016e]
- Updated dependencies [da2f3e3]
  - awaitly@4.0.0

## 0.5.17

### Patch Changes

- Updated dependencies [327f227]
  - awaitly@3.0.0

## 0.5.16

### Patch Changes

- Updated dependencies [e13d94e]
- Updated dependencies [0f9e169]
- Updated dependencies [df3c0a2]
  - awaitly@2.0.0

## 0.5.15

### Patch Changes

- Updated dependencies [6789deb]
  - awaitly@1.35.0

## 0.5.14

### Patch Changes

- Updated dependencies [7b87901]
  - awaitly@1.33.2

## 0.5.13

### Patch Changes

- Updated dependencies [c35805a]
  - awaitly@1.33.1

## 0.5.12

### Patch Changes

- Updated dependencies [f4945cc]
  - awaitly@1.33.0

## 0.5.11

### Patch Changes

- Updated dependencies [8fbe845]
  - awaitly@1.32.2

## 0.5.10

### Patch Changes

- Updated dependencies [68822e0]
  - awaitly@1.32.1

## 0.5.9

### Patch Changes

- Updated dependencies [f48a8e9]
  - awaitly@1.32.0

## 0.5.8

### Patch Changes

- Updated dependencies [5c871f5]
  - awaitly@1.31.1

## 0.5.7

### Patch Changes

- Updated dependencies [52cae14]
  - awaitly@1.31.0

## 0.5.6

### Patch Changes

- Updated dependencies [ed7d7ef]
  - awaitly@1.30.0

## 0.5.5

### Patch Changes

- Updated dependencies [e08ccd0]
  - awaitly@1.29.0

## 0.5.4

### Patch Changes

- Updated dependencies [7a97004]
  - awaitly@1.28.0

## 0.5.3

### Patch Changes

- Updated dependencies [2fae4a4]
  - awaitly@1.27.0

## 0.5.2

### Patch Changes

- Updated dependencies [fe5dddf]
  - awaitly@1.26.0

## 0.5.1

### Patch Changes

- Updated dependencies [5eec7cc]
  - awaitly@1.25.0

## 0.5.0

### Minor Changes

- c3a9f08: - **Docs (awaitly vs Effect)**: Rewrote intro and Quick Comparison for accuracy and tone. Narrowed overlap claim; added scope-of-comparison note; softened bundle and learning-curve wording; corrected error-typing (Effect generally inferred); clarified DI (explicit parameter vs Layers/Context); qualified circuit breaker/saga/durable/HITL as "not shipped as a core feature"; refined observability and resource rows; added per-run dependency injection note; reframed "What awaitly provides" as first-class modules; removed em dashes; aligned durable/HITL/circuit breaker prose.
  - **Docs (Effect-style Layers in awaitly)**: Added workflow-factory pattern, lifecycle note, and "Day-to-day JavaScript ergonomics"; tightened intro and Aside; standardized "construct and execute" and terminology; added mental-model closing line.

### Patch Changes

- Updated dependencies [c3a9f08]
  - awaitly@1.24.0

## 0.4.4

### Patch Changes

- Updated dependencies [98f110a]
  - awaitly@1.23.0

## 0.4.3

### Patch Changes

- Updated dependencies [84bfb7a]
  - awaitly@1.22.0

## 0.4.2

### Patch Changes

- Updated dependencies [f68ccdb]
  - awaitly@1.21.0

## 0.4.1

### Patch Changes

- Updated dependencies [dceec3d]
  - awaitly@1.20.0

## 0.4.0

### Minor Changes

- 34022b8: - **Workflow naming:** `createWorkflow` now takes a required workflow name as the first argument (e.g. `createWorkflow('checkout', deps, options)`). The name is used in visualization, static analysis, and error messages.
  - **Docs:** Updated error-handling, ESLint plugin, functional utilities, visualization, parallel operations, and quick reference to use the new signature and to document event capture and library workflow options.
  - **awaitly-visualizer:** Added `event-capture` test suite and kitchen-sink workflow for event-to-IR and visualization pipelines.

### Patch Changes

- Updated dependencies [34022b8]
  - awaitly@1.19.0

## 0.3.1

### Patch Changes

- Updated dependencies [6119f95]
  - awaitly@1.18.0

## 0.3.0

### Minor Changes

- afc8f6c: Documentation updates, static analyzer improvements, visualizer and ESLint plugin updates, and dependency bumps across packages.

### Patch Changes

- Updated dependencies [afc8f6c]
  - awaitly@1.17.0

## 0.2.8

### Patch Changes

- Updated dependencies [d4cd1ac]
  - awaitly@1.16.0

## 0.2.7

### Patch Changes

- Updated dependencies [23ed022]
  - autotel@2.18.0

## 0.2.6

### Patch Changes

- Updated dependencies [e62eb75]
  - autotel@2.17.0

## 0.2.5

### Patch Changes

- Updated dependencies [8a6769a]
  - autotel@2.16.0

## 0.2.4

### Patch Changes

- Updated dependencies [c68a580]
  - autotel@2.15.0

## 0.2.3

### Patch Changes

- Updated dependencies [78202aa]
  - autotel@2.14.2

## 0.2.2

### Patch Changes

- Updated dependencies [acfd0de]
  - autotel@2.14.1

## 0.2.1

### Patch Changes

- Updated dependencies [47c70fb]
  - autotel@2.14.0

## 0.2.0

### Minor Changes

- 8256dac: Add comprehensive awaitly integration example demonstrating workflow instrumentation with autotel OpenTelemetry. The new `awaitly-example` app showcases successful workflows, error handling, decision tracking, cache behavior, and visualization features. Updated prettier to 3.8.1 across all packages.

### Patch Changes

- Updated dependencies [8256dac]
  - autotel@2.13.0

## 0.1.4

### Patch Changes

- Updated dependencies [3e12422]
  - autotel@2.12.1

## 0.1.3

### Patch Changes

- Updated dependencies [8831cf8]
  - autotel@2.12.0

## 0.1.2

### Patch Changes

- Updated dependencies [92206af]
  - autotel@2.11.0

## 0.1.1

### Patch Changes

- Updated dependencies [e5337b0]
  - autotel@2.10.0

## 0.1.1

### Patch Changes

- Updated dependencies [86ae1a8]
  - autotel@2.10.0
