SET @scale = COALESCE(@scale, 1);
SET SESSION foreign_key_checks = 0;
SET SESSION unique_checks = 0;

DROP DATABASE IF EXISTS bench;
CREATE DATABASE bench CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE bench;

CREATE TABLE customers (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    email VARCHAR(190) NOT NULL,
    name VARCHAR(120) NOT NULL,
    street VARCHAR(160) NOT NULL,
    city VARCHAR(80) NOT NULL,
    country CHAR(2) NOT NULL,
    created_at DATETIME NOT NULL,
    profile JSON NOT NULL,
    UNIQUE KEY customers_email (email),
    KEY customers_country_created (country, created_at)
) ENGINE = InnoDB;

CREATE TABLE categories (
    id SMALLINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    parent_id SMALLINT UNSIGNED NULL,
    title VARCHAR(120) NOT NULL,
    CONSTRAINT categories_parent FOREIGN KEY (parent_id) REFERENCES categories (id)
) ENGINE = InnoDB;

CREATE TABLE products (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    category_id SMALLINT UNSIGNED NOT NULL,
    sku VARCHAR(32) NOT NULL,
    title VARCHAR(160) NOT NULL,
    price DECIMAL(10, 2) NOT NULL,
    description MEDIUMTEXT NOT NULL,
    attributes JSON NOT NULL,
    UNIQUE KEY products_sku (sku),
    CONSTRAINT products_category FOREIGN KEY (category_id) REFERENCES categories (id)
) ENGINE = InnoDB;

CREATE TABLE orders (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    customer_id INT UNSIGNED NOT NULL,
    status VARCHAR(16) NOT NULL,
    total DECIMAL(12, 2) NOT NULL,
    created_at DATETIME NOT NULL,
    reference CHAR(12) NOT NULL,
    shipping JSON NOT NULL,
    UNIQUE KEY orders_reference (reference),
    KEY orders_status_created (status, created_at),
    CONSTRAINT orders_customer FOREIGN KEY (customer_id) REFERENCES customers (id)
) ENGINE = InnoDB;

CREATE TABLE order_items (
    order_id INT UNSIGNED NOT NULL,
    line TINYINT UNSIGNED NOT NULL,
    product_id INT UNSIGNED NOT NULL,
    quantity SMALLINT UNSIGNED NOT NULL,
    unit_price DECIMAL(10, 2) NOT NULL,
    PRIMARY KEY (order_id, line),
    CONSTRAINT order_items_order FOREIGN KEY (order_id) REFERENCES orders (id) ON DELETE CASCADE,
    CONSTRAINT order_items_product FOREIGN KEY (product_id) REFERENCES products (id)
) ENGINE = InnoDB;

CREATE TABLE events (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    customer_id INT UNSIGNED NOT NULL,
    type VARCHAR(32) NOT NULL,
    created_at DATETIME NOT NULL,
    payload JSON NOT NULL,
    KEY events_customer_created (customer_id, created_at),
    KEY events_type (type),
    CONSTRAINT events_customer FOREIGN KEY (customer_id) REFERENCES customers (id)
) ENGINE = InnoDB;

CREATE TABLE settings (
    name VARCHAR(64) NOT NULL PRIMARY KEY,
    value TEXT NULL
) ENGINE = InnoDB;

DELIMITER //

CREATE PROCEDURE bench_fill(statement TEXT, total INT)
BEGIN
    DECLARE position INT DEFAULT 0;
    SET @fill = statement;
    PREPARE fill FROM @fill;

    WHILE position < total DO
        SET @offset = position, @total = total;
        EXECUTE fill USING @offset, @total;
        SET position = position + 50000;
    END WHILE;

    DEALLOCATE PREPARE fill;
END //

DELIMITER ;

SET @customers = ROUND(200000 * @scale);
SET @products = ROUND(20000 * @scale);
SET @orders = ROUND(800000 * @scale);
SET @events = ROUND(1500000 * @scale);

INSERT INTO categories (parent_id, title)
SELECT IF(seq <= 20, NULL, 1 + seq % 20), CONCAT('Category ', seq) FROM seq_1_to_200;

CALL bench_fill('
    INSERT INTO customers (email, name, street, city, country, created_at, profile)
    SELECT CONCAT(''customer'', n, ''@example.test''),
        CONCAT(ELT(1 + n % 8, ''Jan'', ''Eva'', ''Petr'', ''Jana'', ''Karel'', ''Lucie'', ''Tomas'', ''Anna''),
            '' Tester '', n),
        CONCAT(''Fictional street '', n % 997, ''/'', n % 61),
        ELT(1 + n % 6, ''Brno'', ''Praha'', ''Ostrava'', ''Plzen'', ''Olomouc'', ''Zlin''),
        ELT(1 + n % 4, ''CZ'', ''SK'', ''DE'', ''AT''),
        ''2020-01-01'' + INTERVAL n * 7 MINUTE,
        JSON_OBJECT(''newsletter'', n % 3 = 0, ''language'', ELT(1 + n % 3, ''cs'', ''en'', ''de''),
            ''tags'', JSON_ARRAY(CONCAT(''tag'', n % 50), CONCAT(''tag'', n % 17)),
            ''bio'', CONCAT_WS('' '', MD5(n), SHA1(n), MD5(n + 1), SHA1(n + 1), SHA2(n, 256)))
    FROM (SELECT ? + seq AS n FROM seq_1_to_50000) AS s WHERE n <= ?
', @customers);

CALL bench_fill('
    INSERT INTO products (category_id, sku, title, price, description, attributes)
    SELECT 21 + n % 180, CONCAT(''SKU-'', LPAD(n, 8, ''0'')), CONCAT(''Made-up product '', n),
        5 + (n * 37) % 2000,
        CONCAT_WS('' '', REPEAT(CONCAT(SHA2(n, 512), '' ''), 10 + n % 20), ''Fictional description.''),
        JSON_OBJECT(''color'', ELT(1 + n % 5, ''red'', ''green'', ''blue'', ''black'', ''white''),
            ''weight'', n % 5000, ''dimensions'', JSON_ARRAY(n % 100, n % 70, n % 30), ''ean'', SHA1(n))
    FROM (SELECT ? + seq AS n FROM seq_1_to_50000) AS s WHERE n <= ?
', @products);

CALL bench_fill(CONCAT('
    INSERT INTO orders (customer_id, status, total, created_at, reference, shipping)
    SELECT 1 + (n * 7919) % ', @customers, ',
        ELT(1 + n % 5, ''new'', ''paid'', ''shipped'', ''delivered'', ''cancelled''),
        (n * 131) % 100000 / 10,
        ''2021-01-01'' + INTERVAL n * 2 MINUTE,
        CONCAT(''R'', LPAD(n, 11, ''0'')),
        JSON_OBJECT(''carrier'', ELT(1 + n % 4, ''post'', ''courier'', ''pickup'', ''locker''),
            ''tracking'', UPPER(MD5(n)), ''note'', IF(n % 4 = 0, CONCAT(''Leave at door '', SHA1(n)), NULL))
    FROM (SELECT ? + seq AS n FROM seq_1_to_50000) AS s WHERE n <= ?
'), @orders);

CALL bench_fill(CONCAT('
    INSERT INTO order_items (order_id, line, product_id, quantity, unit_price)
    SELECT n, l.seq, 1 + (n * 31 + l.seq * 7) % ', @products, ', 1 + (n + l.seq) % 5, 5 + (n * l.seq) % 900
    FROM (SELECT ? + seq AS n FROM seq_1_to_50000) AS s JOIN seq_1_to_4 AS l
    WHERE n <= ? AND l.seq <= 1 + n % 4
'), @orders);

CALL bench_fill(CONCAT('
    INSERT INTO events (customer_id, type, created_at, payload)
    SELECT 1 + (n * 104729) % ', @customers, ',
        ELT(1 + n % 6, ''login'', ''view'', ''cart'', ''checkout'', ''search'', ''logout''),
        ''2022-01-01'' + INTERVAL n * 20 SECOND,
        JSON_OBJECT(''ip'', CONCAT(''10.'', n % 256, ''.'', (n DIV 256) % 256, ''.'', n % 7),
            ''agent'', ELT(1 + n % 3, ''Mozilla/5.0 (X11; Linux x86_64)'', ''Mozilla/5.0 (Macintosh)'',
                ''Mozilla/5.0 (iPhone)''),
            ''session'', SHA2(n, 256), ''query'', IF(n % 6 = 4, CONCAT(''search '', MD5(n)), NULL))
    FROM (SELECT ? + seq AS n FROM seq_1_to_50000) AS s WHERE n <= ?
'), @events);

DROP PROCEDURE bench_fill;

INSERT INTO settings (name, value) VALUES
    ('currency', 'CZK'),
    ('terms', REPEAT('Fictional terms. ', 200));

CREATE VIEW paid_orders AS SELECT id, customer_id, total, created_at FROM orders WHERE status = 'paid';

CREATE TRIGGER orders_status AFTER UPDATE ON orders FOR EACH ROW
    INSERT INTO events (customer_id, type, created_at, payload)
    VALUES (NEW.customer_id, 'status', NOW(), JSON_OBJECT('order', NEW.id, 'status', NEW.status));

CREATE PROCEDURE customer_orders(customer INT UNSIGNED)
    SELECT id, status, total FROM orders WHERE customer_id = customer ORDER BY created_at;

ANALYZE TABLE customers, categories, products, orders, order_items, events, settings;
