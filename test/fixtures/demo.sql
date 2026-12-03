CREATE DATABASE IF NOT EXISTS shop CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE shop;

CREATE TABLE customers (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    email VARCHAR(190) NOT NULL,
    name VARCHAR(120) NOT NULL,
    phone VARCHAR(32) NULL,
    country CHAR(2) NOT NULL DEFAULT 'CZ',
    created_at DATETIME NOT NULL,
    notes TEXT NULL
) ENGINE = InnoDB;

CREATE TABLE products (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    sku VARCHAR(32) NOT NULL,
    title VARCHAR(160) NOT NULL,
    price DECIMAL(10, 2) NOT NULL,
    price_with_vat DECIMAL(10, 2) AS (ROUND(price * 1.21, 2)) VIRTUAL,
    UNIQUE KEY products_sku (sku)
) ENGINE = InnoDB;

CREATE TABLE orders (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    customer_id INT UNSIGNED NOT NULL,
    status VARCHAR(16) NOT NULL,
    total DECIMAL(10, 2) NOT NULL DEFAULT 0,
    created_at DATETIME NOT NULL,
    reference VARCHAR(20) NOT NULL,
    KEY orders_created_at (created_at),
    CONSTRAINT orders_customer FOREIGN KEY (customer_id) REFERENCES customers (id)
) ENGINE = InnoDB;

CREATE TABLE order_items (
    order_id INT UNSIGNED NOT NULL,
    line INT UNSIGNED NOT NULL,
    product_id INT UNSIGNED NOT NULL,
    quantity INT UNSIGNED NOT NULL,
    unit_price DECIMAL(10, 2) NOT NULL,
    PRIMARY KEY (order_id, line),
    CONSTRAINT order_items_order FOREIGN KEY (order_id) REFERENCES orders (id) ON DELETE CASCADE,
    CONSTRAINT order_items_product FOREIGN KEY (product_id) REFERENCES products (id)
) ENGINE = InnoDB;

CREATE TABLE audit_log (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    order_id INT UNSIGNED NOT NULL,
    message VARCHAR(255) NOT NULL,
    logged_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE = InnoDB;

CREATE TABLE settings (
    name VARCHAR(64) NOT NULL PRIMARY KEY,
    value VARCHAR(255) NULL,
    payload BLOB NULL
) ENGINE = Aria;

INSERT INTO customers (email, name, phone, country, created_at, notes)
SELECT CONCAT('customer', seq, '@example.test'),
    CONCAT('Test Customer ', seq),
    IF(seq % 3 = 0, NULL, CONCAT('+420 000 ', LPAD(seq, 6, '0'))),
    ELT(1 + seq % 4, 'CZ', 'SK', 'DE', 'AT'),
    '2024-01-01 00:00:00' + INTERVAL seq MINUTE,
    IF(seq % 10 = 0, 'Fictional note for testing', NULL)
FROM seq_1_to_5000;

INSERT INTO products (sku, title, price)
SELECT CONCAT('SKU-', LPAD(seq, 5, '0')), CONCAT('Demo product ', seq), 10 + (seq % 90)
FROM seq_1_to_200;

INSERT INTO orders (customer_id, status, total, created_at, reference)
SELECT 1 + (seq * 7) % 5000,
    ELT(1 + seq % 4, 'new', 'paid', 'shipped', 'cancelled'),
    0,
    '2024-02-01 00:00:00' + INTERVAL seq * 3 MINUTE,
    CONCAT('R', LPAD(seq, 8, '0'))
FROM seq_1_to_20000;

INSERT INTO order_items (order_id, line, product_id, quantity, unit_price)
SELECT o.id, l.seq, 1 + (o.id + l.seq) % 200, 1 + (o.id % 3), 10 + ((o.id + l.seq) % 90)
FROM orders o JOIN seq_1_to_2 l;

UPDATE orders o SET total = (SELECT SUM(quantity * unit_price) FROM order_items i WHERE i.order_id = o.id);

INSERT INTO settings (name, value, payload) VALUES
    ('currency', 'CZK', NULL),
    ('logo', NULL, X'89504E470D0A1A0A');

CREATE VIEW paid_orders AS SELECT id, customer_id, total, created_at FROM orders WHERE status = 'paid';

CREATE TRIGGER orders_audit AFTER UPDATE ON orders FOR EACH ROW
    INSERT INTO audit_log (order_id, message) VALUES (NEW.id, CONCAT('status ', OLD.status, ' -> ', NEW.status));

CREATE PROCEDURE order_count() SELECT COUNT(*) AS orders FROM orders;

CREATE DATABASE IF NOT EXISTS blog CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE blog;

CREATE TABLE users (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    username VARCHAR(64) NOT NULL,
    created_at DATETIME NOT NULL
) ENGINE = InnoDB;

CREATE TABLE posts (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    user_id INT UNSIGNED NOT NULL,
    title VARCHAR(200) NOT NULL,
    body TEXT NOT NULL,
    published_at DATETIME NULL
) ENGINE = InnoDB;

CREATE TABLE comments (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    post_id INT UNSIGNED NOT NULL,
    user_id INT UNSIGNED NOT NULL,
    body TEXT NOT NULL
) ENGINE = InnoDB;

INSERT INTO users (username, created_at)
SELECT CONCAT('writer', seq), '2024-01-01' + INTERVAL seq DAY FROM seq_1_to_50;

INSERT INTO posts (user_id, title, body, published_at)
SELECT 1 + seq % 50, CONCAT('Demo post ', seq), REPEAT('Lorem ipsum. ', 20),
    IF(seq % 5 = 0, NULL, '2024-03-01' + INTERVAL seq HOUR)
FROM seq_1_to_500;

INSERT INTO comments (post_id, user_id, body)
SELECT 1 + seq % 500, 1 + seq % 50, CONCAT('Fictional comment ', seq) FROM seq_1_to_2000;
