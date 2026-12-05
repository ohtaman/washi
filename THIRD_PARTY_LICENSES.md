# Third-Party Licenses & Attributions

WaSHI (`@ohtaman/washi`) is an open-source mathematical modeling framework distributed under the **MIT License**.

Depending on the solver you choose at runtime, WaSHI interacts with the following third-party optimization engines. This document provides copyright notices and license information for these underlying solvers.

---

## 1. HiGHS (Default Solver)

- **Role**: Default Linear, Mixed-Integer & Convex Quadratic Programming Engine (WebAssembly)
- **License**: **MIT License**
- **Official Website**: [https://highs.dev/](https://highs.dev/)
- **Upstream Repository**: [ERGO-Code/HiGHS](https://github.com/ERGO-Code/HiGHS)
- **Compilation**: Directly compiled from official upstream source (`v1.15.1`, pure MIT build without optional METIS/AMD/BLAS dependencies) to WebAssembly via native C API (`highs_c_api.h`)
- **Embedded Third-Party Notices**: Upstream HiGHS includes permissive header-only components (such as `filereaderlp` and `pdqsort`); see upstream [`THIRD_PARTY_NOTICES.md`](https://github.com/ERGO-Code/HiGHS/blob/v1.15.1/THIRD_PARTY_NOTICES.md) for full details.

```text
MIT License

Copyright (c) 2026 HiGHS

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## 2. Z3 Theorem Prover (Optional Peer Dependency)

- **Role**: SMT Logic & Unsatisfiable Core Diagnosis Engine (WebAssembly)
- **Package**: [`z3-solver`](https://www.npmjs.com/package/z3-solver) *(unbundled optional peer dependency; not shipped inside `@ohtaman/washi`)*
- **License**: **MIT License**
- **Upstream Repository**: [Z3Prover/z3](https://github.com/Z3Prover/z3)

```text
Z3
Copyright (c) Microsoft Corporation
All rights reserved. 
MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED *AS IS*, WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

---

## 3. GLPK / glpk.js (Optional Solver Plugin)

- **Role**: Optional Linear Programming Solver
- **Package**: [`glpk.js`](https://www.npmjs.com/package/glpk.js) *(unbundled optional peer dependency; never statically or dynamically bundled inside `@ohtaman/washi`)*
- **License**: **GNU General Public License v3.0 (GPL-3.0)**
- **Upstream Repository**: [jvail/glpk.js](https://github.com/jvail/glpk.js)
- **Notice**: WaSHI isolates GLPK support into an unbundled adapter (`@ohtaman/washi/solvers/glpk`). It loads user-installed `glpk.js` dynamically only when explicitly imported. If your application requires a strictly permissive license (e.g., proprietary enterprise deployments), stick to the default **HiGHS** (MIT), bundled **Pumpkin** (MIT), or optional **Z3** (MIT) engines.

```text
GNU GENERAL PUBLIC LICENSE
Version 3, 29 June 2007

Copyright (C) 2007 Free Software Foundation, Inc. <http://fsf.org/>
Everyone is permitted to copy and distribute verbatim copies
of this license document, but changing it is not allowed.

For the full license text of GPL-3.0, please refer to:
https://www.gnu.org/licenses/gpl-3.0.txt
```

---

## 4. Pumpkin Constraint Programming Solver (Bundled Solver Plugin)

- **Role**: Bundled Lazy Clause Generation (LCG) Constraint Programming Solver (WebAssembly)
- **License**: **MIT License**
- **Upstream Repository**: [ConSol-Lab/Pumpkin](https://github.com/ConSol-Lab/Pumpkin)
- **Bundled Asset**: Directly compiled from upstream crates (`pumpkin-core`, `pumpkin-constraints`, `pumpkin-conflict-resolvers` `v0.5.0`) to WebAssembly and shipped with WaSHI (`@ohtaman/washi/solvers/pumpkin`); transitive Rust WASM dependencies are strictly permissive (`MIT`, `Apache-2.0`, `Unicode-3.0`).

```text
MIT License

Copyright (c) 2024 ConSol Lab (TU Delft) / Pumpkin Developers and Contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
