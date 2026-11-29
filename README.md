# Flagsmith YAML (`fm`)

Declarative, Prisma/Drizzle-style bi-directional sync and drift-aware GitOps for Flagsmith feature flags.

## ⚡ Why `fm`

* **Dashboard toggles happen at 2:00 AM.** Instead of blindly overwriting production like `kubectl apply`, `fm` gives you a 2-way workflow:
  1. `fm pull` — introspects a live Flagsmith project into `flagsmith.yaml`.
  2. `fm diff` — previews local vs. remote drift before anything mutates.
  3. `fm apply` — reconciles flags, environment overrides, multivariate splits, and experiment metrics (previewing drift before overwriting).

---

## 🚀 Try the Demo Flow

Need a local Flagsmith instance? This repo includes Flagsmith's [`docker-compose.yml`](docker-compose.yml) (Postgres + API/UI + Experimentation).

```bash
npm install -g @sahilgupta09/flagsmith
```

### 1. Start Self-Hosted Flagsmith (Terminal 1)
```bash
docker compose up
```
1. Open **`http://localhost:8000`** *(use Incognito if other `localhost` cookies trigger a 400 header-size error)* and create an account + project.
2. Copy an Admin/API key from **Account Settings → API Keys** (`http://localhost:8000/account`) or **Organisation Settings → API Keys** (`http://localhost:8000/organisation/1/settings?tab=keys`) *(not Environment SDK Keys)*.

### 2. Generate a starter `flagsmith.yaml` (Terminal 2)
```bash
fm init
```
Choose **Start from a Starter Template** (e.g., B2B SaaS, AI/LLM, or E-Commerce) — or **Connect to a live Flagsmith project** directly with your key and `http://localhost:8000`.

### 3. Link & Push Flags Live (Terminal 2)
```bash
fm apply
```
If `.env` doesn't have credentials yet, `fm apply` asks for your API key, lets you pick **Self-Hosted** (`http://localhost:8000` — automatically normalized and pinged), saves `.env`, binds your project, and pushes all flags and metrics live. Refresh **`http://localhost:8000`** to see them in the dashboard.

*(Prefer configuring `.env` manually? Copy [`.env.example`](.env.example) to `.env` before running `fm diff` / `fm apply`.)*

---

## 🛠 Commands

### `fm init`
Interactive setup wizard — scaffold a starter `flagsmith.yaml` or connect to Flagsmith Cloud / Self-Hosted to introspect existing flags.

### `fm pull`
Reverse-sync live Flagsmith features, environment overrides, multivariate splits, and experiment metrics into `flagsmith.yaml`:
```bash
fm pull
```

### `fm diff` (alias: `fm status`)
Compare `flagsmith.yaml` against live Flagsmith (`+` create, `~` update, `-` delete):
```bash
fm diff
fm diff --no-prune   # exclude remote-only flags from deletion
```

### `fm apply` (alias: `fm push`)
Reconcile `flagsmith.yaml` with Flagsmith:
```bash
fm apply --dry-run   # preview without mutating
fm apply             # review plan and confirm interactively
fm apply -y          # auto-confirm (CI/CD)
fm apply --no-prune  # keep remote flags absent from YAML
```

### `fm validate [file]`
Offline Zod validation for syntax, duplicate keys, and multivariate split rules:
```bash
fm validate flagsmith.yaml
```

### `fm schema`
Generate `flagsmith.schema.json` for IDE autocompletion (`--print` writes to stdout):
```bash
fm schema
```
```yaml
# yaml-language-server: $schema=./flagsmith.schema.json
```
Or reference the hosted schema directly:
```yaml
# yaml-language-server: $schema=https://cdn.jsdelivr.net/gh/Sahil-Gupta584/flagsmith-project@main/flagsmith.schema.json
```

---

## 📄 Manifest Example (`flagsmith.yaml`)

```yaml
version: 1
project:
  id: 1042
  name: "My Core Application"

flags:
  - key: checkout_v2
    description: "Redesigned checkout flow with one-click payment"
    type: STANDARD
    default_enabled: false
    value: null
    environments:
      - name: development
        enabled: true
      - name: staging
        enabled: true
      - name: production
        enabled: false

  - key: hero_button_color
    description: "Multivariate A/B experiment on CTA button color"
    type: MULTIVARIATE
    default_enabled: true
    value: "blue"
    target_metric:
      name: "checkout_conversion_rate"
      description: "User completed payment after clicking hero CTA"
      aggregation: "occurrence"
      direction: "up"
    variants:
      - value: "green"
        percentage: 50
    environments:
      - name: production
        enabled: true
```

### Environment Overrides
* `name` must match the Flagsmith environment name (case-sensitive).
* `value` is optional; if omitted, it inherits the flag's root `value`.
* For multivariate flags, root `value` is the control arm and environment `value` overrides the control per environment.

### Multivariate Experiments
Root `value` is the **control**; `variants` lists only **challengers** (percentages must total **100% or less**, remainder goes to control):
```yaml
  value: "control"
  variants:
    - value: "variant-a"
      percentage: 30
    - value: "variant-b"
      percentage: 30
# control receives 40%
```

---

## 📦 Monorepo & Development

```text
├── apps/cli/             # CLI binary (`fm`, bundled via tsup)
└── packages/
    ├── api-client/       # Flagsmith REST client (Cloud & Self-Hosted, v1 fallback)
    ├── core/             # Zod schema, YAML parser/serializer, .env helper & reconciler
    └── tsconfig/         # Shared TypeScript configs
```

```bash
npm install
npm run build
npm test
npm run fm -- init        # run CLI directly from source
```

> **Official Flagsmith CLI Note:** `fm` (`@sahilgupta09/flagsmith`) is a standalone declarative YAML & GitOps workflow built over Flagsmith's REST API, designed to complement—and optionally integrate into—the official open-source Flagsmith CLI.
