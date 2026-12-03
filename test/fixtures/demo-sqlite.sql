CREATE TABLE customers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email VARCHAR(190) NOT NULL UNIQUE,
    name VARCHAR(120) NOT NULL,
    phone VARCHAR(32),
    country CHAR(2) NOT NULL DEFAULT 'CZ',
    created_at DATETIME NOT NULL,
    notes TEXT
);

CREATE TABLE products (
    id INTEGER PRIMARY KEY,
    sku VARCHAR(32) NOT NULL,
    title VARCHAR(160) NOT NULL,
    price NUMERIC(10, 2) NOT NULL,
    price_with_vat NUMERIC(10, 2) GENERATED ALWAYS AS (round(price * 1.21, 2)) VIRTUAL
);

CREATE UNIQUE INDEX products_sku ON products (sku);

CREATE TABLE orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    customer_id INTEGER NOT NULL REFERENCES customers (id),
    status VARCHAR(16) NOT NULL,
    total NUMERIC(10, 2) NOT NULL DEFAULT 0,
    created_at DATETIME NOT NULL,
    reference VARCHAR(20) NOT NULL
);

CREATE INDEX orders_created_at ON orders (created_at);

CREATE TABLE order_items (
    order_id INTEGER NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
    line INTEGER NOT NULL,
    product_id INTEGER NOT NULL REFERENCES products (id),
    quantity INTEGER NOT NULL,
    unit_price NUMERIC(10, 2) NOT NULL,
    PRIMARY KEY (order_id, line)
);

CREATE TABLE settings (
    name VARCHAR(64) NOT NULL PRIMARY KEY,
    value VARCHAR(255),
    payload BLOB
);

CREATE TABLE audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id INTEGER NOT NULL,
    message VARCHAR(255) NOT NULL,
    logged_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TRIGGER orders_audit AFTER UPDATE OF status ON orders
BEGIN
    INSERT INTO audit_log (order_id, message) VALUES (NEW.id, 'status ' || OLD.status || ' -> ' || NEW.status);
END;

CREATE VIEW order_totals AS
SELECT c.email, count(o.id) AS orders, sum(o.total) AS total
FROM customers c LEFT JOIN orders o ON o.customer_id = c.id
GROUP BY c.id;

WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 400)
INSERT INTO customers (email, name, phone, country, created_at, notes)
SELECT 'customer' || n || '@example.test', 'Test Customer ' || n,
    CASE WHEN n % 3 = 0 THEN NULL ELSE '+420 000 ' || printf('%06d', n) END,
    CASE n % 4 WHEN 0 THEN 'CZ' WHEN 1 THEN 'SK' WHEN 2 THEN 'DE' ELSE 'AT' END,
    datetime('2024-01-01 00:00:00', '+' || n || ' minutes'),
    CASE WHEN n % 10 = 0 THEN 'Fictional note for testing' END
FROM seq;

WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 200)
INSERT INTO products (sku, title, price)
SELECT 'SKU-' || printf('%05d', n), 'Demo product ' || n, 10 + n FROM seq;

WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 2000)
INSERT INTO orders (customer_id, status, total, created_at, reference)
SELECT 1 + (n * 7) % 400, CASE n % 5 WHEN 0 THEN 'cancelled' WHEN 1 THEN 'paid' WHEN 2 THEN 'shipped'
    WHEN 3 THEN 'new' ELSE 'paid' END, 20 + (n * 13) % 200, datetime('2024-02-01 00:00:00', '+' || (n * 3) || ' minutes'),
    'R' || printf('%08d', n)
FROM seq;

WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 2000)
INSERT INTO order_items (order_id, line, product_id, quantity, unit_price)
SELECT n, 1, 1 + n % 200, 1 + n % 3, 10 + n % 200 FROM seq;

INSERT INTO settings (name, value, payload) VALUES
    ('currency', 'CZK', NULL),
    ('vat', '21', NULL),
    ('logo', NULL, X'89504E470D0A1A0A');
