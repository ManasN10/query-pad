.DEFAULT_GOAL := help
SEEDS ?= 100
KILLS ?= 50
USERS ?= 2 10 50

help: ## List the commands
	@grep -E '^[a-z-]+:.*##' $(MAKEFILE_LIST) | awk -F ':.*## ' '{printf "  make %-14s %s\n", $$1, $$2}'

setup: .env ## Install packages, the test browser and the containers
	@node -e "if (parseInt(process.versions.node) < 26) { console.error('Node 26 or newer is needed. This is ' + process.version); process.exit(1) }"
	@docker info >/dev/null 2>&1 || { echo "Docker isn't running. Open Docker Desktop, then run this again."; exit 1; }
	@command -v pnpm >/dev/null 2>&1 || npm install -g pnpm@12.31.0
	pnpm install --frozen-lockfile
	@[ -n "$$CHROME_PATH" ] || pnpm exec playwright install chromium
	docker pull -q node:26-slim
	docker compose up -d --wait

.env:
	@node -e "const f=require('fs');f.writeFileSync('.env',f.readFileSync('.env.example','utf8').replace('SESSION_SECRET=','SESSION_SECRET='+require('crypto').randomBytes(32).toString('hex')))"
	@echo "Created .env with a new SESSION_SECRET"

build:
	@[ -d node_modules ] && command -v pnpm >/dev/null 2>&1 || { echo "Run make setup first."; exit 1; }
	pnpm build

verify: build ## Every fast check: format, lint, types, unit, 5 merge seeds, attacks, browsers
	pnpm format:check
	pnpm lint
	pnpm types
	pnpm test
	node tests/converge/main.ts --seeds 5
	node tests/attack/main.ts
	pnpm exec playwright test

converge: ## Merge test: make converge SEEDS=100
	node tests/converge/main.ts --seeds $(SEEDS) --out docs/results/converge.json

crash-test: ## Kill the server while people type, 50 times
	node tests/crash/main.ts --kills $(KILLS) --out docs/results/crash.json

attack: ## Try every attack on the query sandbox
	node tests/attack/main.ts --out docs/results/attack.json

load: ## Latency test: make load USERS=50, or 2, 10 and 50 without USERS
	node tests/load/main.ts $(USERS) $(if $(filter 3,$(words $(USERS))),--out docs/results/load.json)

demo: build ## Start everything and open two windows
	docker compose up -d --wait
	node --env-file=.env scripts/demo.ts

release-check: ## Test a fresh clone, the README numbers and note, and scan for secrets
	node scripts/release-check.ts

clean-data: ## List downloaded and rebuilt data, then delete it. Asks first
	node scripts/clean-data.ts

.PHONY: help setup build verify converge crash-test attack load demo release-check clean-data
