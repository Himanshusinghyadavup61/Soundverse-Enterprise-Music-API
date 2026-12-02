.PHONY: demo up down test test-unit logs

demo:
	docker compose up --build -d
	@echo "Waiting for services... Dashboard: http://localhost:5173 | API Docs: http://localhost:3000/docs"
	docker compose --profile test run --rm test

up:
	docker compose up --build

down:
	docker compose down -v

test:
	docker compose up -d postgres redis
	docker compose --profile test run --rm test

test-unit:
	npm run test:unit --workspace=apps/api

logs:
	docker compose logs -f api worker
