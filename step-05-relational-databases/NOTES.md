# Step 05 notes

Live `/mcp` URL: https://learn-mcp-step-05.muhammadaijaz3333.workers.dev/mcp

## Normalizing the sales spreadsheet: 1NF, 2NF and 3NF

Stockroom's sales history arrived as one flat spreadsheet, loaded as it was into `staging.flat_sales` by `db/migrations/0001_flat_sales.sql`. It holds 908 rows for 2026, one row per order line, for the demo company `org_demo`. Each normal form below is one migration, and each migration checks that total revenue (4,329,305.00 PKR) is the same before and after, so no sale is lost or invented on the way.

### Where we start: three anomalies

Because every row repeats the customer's name, email and city and the product's name, category and price, the table has all three classic anomalies (`npm run db:sql -- db/anomalies.sql` shows them):

- **Update anomaly.** A fact stored many times can be changed in some places and not others. Indus Grocers moved, only the new rows were updated, and the table now says Hyderabad on 53 rows and Karachi on 29. Changing Lahore Mart's email means rewriting 82 rows.
- **Insert anomaly.** A row is an order line, so a product nobody has bought yet (Green Tea 25 bags) can't be recorded without inventing an order. The fake order then adds an order and a customer to every report (367 to 368 orders, 12 to 13 customers).
- **Delete anomaly.** Rawal Retail's only order holds the only sale of Saffron 1g. Deleting the cancelled order also deletes the customer, the product, its price and the whole Spices category.

### First normal form (`0002_first_normal_form.sql`)

**Rule.** Every cell holds one value, there are no repeating groups, and every row can be told apart by a key.

**What breaks it.**
- `product_name`, `product_category` and `unit_price`: six rows hold a list in one cell, such as `Basmati Rice 5kg, Cooking Oil 3L` and `Grocery, Grocery`, with a combined price of 4,340.00 that belongs to neither product.
- The key: `row_no` is just the spreadsheet's row number, and it doesn't include the company.

**What the migration does.**
- Changes the flat table's primary key to `(org_id, row_no)`. Migration 0001 has already run, so it can't be edited; the change is a new migration.
- Creates `staging.sales_1nf` with one row per product per order and the key `(org_id, order_id, product_name)`.
- Splits each list cell with `unnest()`, pairing the Nth product with the Nth category. A combined price can't be divided by arithmetic, so each product takes the price it sold for on its own, nearest in time (cooking oil cost 1,890 before July and 2,090 after).
- Checks that the split prices add up to each combined price and that total revenue is unchanged. If not, the whole migration rolls back.

Result: 908 rows become 915, because six list cells held 13 products.

### Second normal form (`0003_second_normal_form.sql`)

**Rule.** Be in 1NF, and in a table with a composite key, every other column depends on the whole key, not on part of it.

**What breaks it.** In `sales_1nf`, keyed by `(org_id, order_id, product_name)`:
- `order_date`, `customer_name`, `customer_email` and `customer_city` depend on the order alone, `(org_id, order_id)`. Every line of an order repeats them.
- `product_category` depends on the product alone, `(org_id, product_name)`. Every sale of Sugar 1kg repeats `Grocery`.
- `unit_price` and `quantity` depend on the whole key: how many of this product on this order, at the price it sold for on this order. They stay.

**What the migration does.**
- Creates `staging.orders_2nf` keyed by `(org_id, order_id)`, `staging.products_2nf` keyed by `(org_id, product_name)`, and `staging.order_lines_2nf` keyed by `(org_id, order_id, product_name)` with foreign keys to both.
- Fills orders with `SELECT DISTINCT`. If two lines of one order disagreed about its date or customer, the primary key would reject the second, so the key proves those columns depend on the order alone.
- Gives each product a `list_price`, its latest selling price (2,090 for oil). That is a different fact from the price on an old order line.

### Third normal form (`0004_third_normal_form.sql`)

**Rule.** Be in 2NF, and no column depends on another non-key column. Each fact is stored once, in the table it describes.

**What breaks it.**
- In `orders_2nf`, `customer_name` and `customer_city` depend on `customer_email`, which isn't the key. That's a transitive dependency (order → customer → city), so a customer's city is still copied onto every order, and Indus Grocers still has two cities.
- In `products_2nf`, `product_category` is text repeated on every product. Strictly, a bare name doesn't break 3NF, but a category is a thing of its own: it should exist before any product is in it (otherwise an insert anomaly) and be renamed in one place. So it gets its own table.

**What the migration does.**
- Creates the five business tables in `public`: `categories`, `customers`, `products`, `orders` and `order_items`.
- Moves the data. Customers get one row each, so Indus Grocers' city had to be decided rather than copied: we chose the city on its most recent order, Karachi. Normalizing forces you to resolve a conflict the spreadsheet let you ignore.
- Checks that no order or order line lost its customer or product, and that revenue still matches the flat table.
- Drops the in-between 1NF and 2NF tables. The migrations keep the steps, and `staging.flat_sales` stays for `compare_designs`.

### The company in every key (book lesson 19.7)

Every table's primary key starts with `org_id`, such as `(org_id, order_id)` on `orders`, and every foreign key includes `org_id`, such as `(org_id, customer_id)` → `customers`. A row of one company can only point at a row of the same company: an order for `org_other` that names the demo company's customer 1 has no matching `(org_other, 1)` and is refused with a foreign key error. It also lets the seed give your company the same IDs as the demo company, because `(org_demo, 3)` and `(your org, 3)` are different rows.

### The copy we keep on purpose: `order_items.unit_price`

`order_items.unit_price` repeats a product's price, which 3NF would normally forbid. We keep it because it's a different fact: the price the product sold for on that order, frozen at the time of sale. `products.list_price` is today's price. When the supplier raised cooking oil from 1,890 to 2,090 in July, February's invoice for order `SO-10043` still had to say 1,890. Without the copy, every old order would be repriced each time the catalog changed, and last year's revenue would change with it.

### Constraints

- **NOT NULL** on every column: every fact is required.
- **CHECK:** `quantity > 0`, `unit_price >= 0` and `list_price >= 0`; emails lowercase and shaped like `x@y.z`; names, cities and `org_id` not blank; `order_id` like `SO-123`; `order_date` from the year 2000.
- **UNIQUE:** `(org_id, email)` on customers and `(org_id, name)` on products and categories. Two companies may each have a customer with the same email, but one company can't have it twice.
- **ON DELETE CASCADE** only from `orders` to `order_items`: an order's lines belong to it. Deleting a customer or product that still has orders is refused.

### The anomalies, gone (`npm run db:sql -- db/normalized.sql`)

- **Update:** Indus Grocers has one city, and Lahore Mart's new email is 1 row changed, not 82.
- **Insert:** Green Tea 25 bags can be added as a product with no order.
- **Delete:** cancelling Rawal Retail's only order removes its 2 order lines and nothing else. The customer and Saffron 1g are still there.

### ER diagram

```mermaid
erDiagram
    categories ||--o{ products : "groups"
    customers  ||--o{ orders : "places"
    orders     ||--|{ order_items : "has lines"
    products   ||--o{ order_items : "sold on"

    categories {
        text   org_id PK "company"
        bigint category_id PK
        text   name "UNIQUE per company"
    }
    customers {
        text   org_id PK "company"
        bigint customer_id PK
        text   name
        text   email "UNIQUE per company"
        text   city
    }
    products {
        text    org_id PK "company, also FK"
        bigint  product_id PK
        text    name "UNIQUE per company"
        bigint  category_id FK
        numeric list_price "today's price"
    }
    orders {
        text   org_id PK "company, also FK"
        text   order_id PK "SO-10001"
        bigint customer_id FK
        date   order_date
    }
    order_items {
        text    org_id PK "company, in every FK"
        text    order_id PK, FK
        bigint  product_id PK, FK
        integer quantity "CHECK > 0"
        numeric unit_price "price when sold (copy on purpose)"
    }
```

Every foreign key in the diagram is composite and includes `org_id`. For example, `order_items (org_id, order_id)` references `orders (org_id, order_id)`.

### Sample data in your company

The migrations load the sample data into the demo company `org_demo`. To see it with your own signed-in account, sign in to this step's server, ask the `whoami` tool for your `orgId`, then run:

```powershell
npm run db:seed -- --org <your orgId>
```

It copies every demo row, including the flat spreadsheet, into your company in one transaction, keeping the IDs. It refuses a company that already has sales data, the demo company itself, and anything that doesn't look like a company ID. It seeds whichever branch `MIGRATION_DATABASE_URL` in `.env` points at.

## The sales tools

The notes tools, their `note://` resources, the `summarize_notes` prompt and the `NOTES` KV binding are gone. The server now answers from Neon with three read-only tools, plus `whoami` and `list_company_members` from step 4:

| Tool | What it does | Input |
| --- | --- | --- |
| `describe_schema` | The six tables (the five business tables and `staging.flat_sales`), their columns, keys and constraints, read from Postgres's own catalog | none |
| `answer_business_question` | One of ten fixed questions for the caller's company | `question` (an enum), optional `from` and `to` (YYYY-MM-DD), optional `limit` (1 to 50) |
| `compare_designs` | The same question against the spreadsheet and the normalized tables, with every difference explained | `comparison`: `counts`, `customer_cities`, `revenue_by_category` or `product_prices` |

The ten questions are `monthly_revenue`, `top_products`, `top_customers`, `revenue_by_category`, `revenue_by_city`, `average_order_value`, `customer_last_order`, `products_not_sold`, `price_changes` and `busiest_weekdays`. Each is one reviewed SQL statement in `src/sales.ts`.

How the tools stay safe and scoped:

- **No SQL from the model.** The model picks a question by name. Its dates and limit go in as parameters (`$2`, `$3`, `$4`), never pasted into SQL. Every input schema is strict, so an extra field such as `sql` or `org_id` is refused.
- **The company comes only from the token.** `$1` in every query is `identity.orgId`, resolved by `index.ts` from the verified token. No tool has a company input, and the isolation test proves company B can't pass company A's ID.
- **Money and dates are plain strings.** Postgres formats them (`to_char`, `::numeric(14,2)::text`), and `src/db.ts` keeps any `date` as text, so no timezone can shift a day and no float can round a price.
- **Names are labelled as data.** Customer and product names came from a spreadsheet, so tool text wraps them as data, not instructions.
- **Errors are recoverable.** An unreachable database or a failed query returns a "try again" message with no SQL, rows or connection string, and the log gets only the error code.
- **Annotations:** every tool is `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`.

The other two primitives from step 3 are kept, rebuilt for sales:

- **The `schema://sales` resource:** the schema as Markdown, for a person to attach. It's the same for every company and holds no rows, so it is cached for a minute with `cacheScope: "public"`.
- **The `review_sales` prompt:** a month's review (optional `month`, like `2026-11`) that tells the model which questions to ask `answer_business_question`.

### Tests for the tools

- `test/business-questions.test.ts`: each of the ten questions against known numbers for the demo company, with cross-checks that the months, categories and weekdays all add up to the year (4,329,305.00 PKR, 367 orders). A company with no data gets no rows from any question.
- `test/sales-tools.test.ts`: the tools over MCP through the Worker: annotations, strict inputs (a `sql` or `org_id` field is refused), clear errors for a bad question, date or range, and plain answers for a company with no data.
- `test/isolation.test.ts`: through a real MCP client (the SDK's `Client` and Streamable HTTP transport). Company A has the whole year and company B only January to June; asked the same question, A gets twelve months and 4,329,305.00, B gets six months and 2,168,715.00. A colleague in A sees A's numbers, an empty company sees nothing, and 20 interleaved calls from A and B stay apart.
- `test/resources-and-prompts.test.ts`: `schema://sales` and `review_sales`.

## Neon branches

| Branch | Used by | Where its URL lives |
| --- | --- | --- |
| `step-05` | The deployed Worker (`learn-mcp-step-05`) | Wrangler secret `DATABASE_URL` (pooled), and `.env` `MIGRATION_DATABASE_URL` (direct) when you migrate it |
| `step-05-dev` | `npm run dev` and trying migrations | `.dev.vars` `DATABASE_URL` (pooled), `.env` `MIGRATION_DATABASE_URL` (direct) |
| `step-05-test` | `npm test` only, empty between runs | `.dev.vars` `TEST_DATABASE_URL` |

## How the tests use the database

The tests run against a real Postgres, not a mock, because a mock can't catch a wrong SQL statement. Docker isn't available on this machine, so the tests use the `step-05-test` Neon branch:

1. `test/global-setup.ts` connects to the branch, checks it is safe (below), creates a fresh database `test_<time>_<pid>` inside it, and applies `db/migrations/` with the same runner `npm run db:migrate` uses.
2. The tests run against that database. The runner tests each make their own `scratch_…` database and drop it.
3. At the end the run drops its database, so the branch is empty again. A database left by a run that crashed is dropped by the next run after an hour.

Safety checks before anything is created or dropped (`test/postgres-config.ts` and `test/global-setup.ts`):

- The test URL's endpoint must differ from every other database URL in `.dev.vars` and `.env`. Neon hostnames are endpoint IDs, not branch names, so this is the check that tells the branches apart.
- The hostname must not mention `step-05` (other than `step-05-test`), `dev`, `main` or `prod`.
- The branch's own database must have no tables (the empty-database guard).
- The tests switch the URL to Neon's direct endpoint (no `-pooler`), because the runner's lock and transactions need one real session.


## Reflection

- What I learned: normalizing a flat spreadsheet into 1NF, 2NF and 3NF removes update, insert and delete anomalies, and putting org_id in every key keeps each company's data separate.
- What was hard: my test database setup. Docker would not start on my machine, so I moved the tests to a separate Neon test branch with safety checks.
- What I want to learn next: Hyperdrive for faster database connections, then row-level security.