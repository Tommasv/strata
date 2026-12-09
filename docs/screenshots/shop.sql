-- A made-up online store for the README screenshots. Every name, e-mail and address is invented.
CREATE DATABASE IF NOT EXISTS shop CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE shop;

CREATE TABLE first_names (id INT PRIMARY KEY, name VARCHAR(40) NOT NULL);
INSERT INTO first_names VALUES (0, 'Ada'), (1, 'Bruno'), (2, 'Clara'), (3, 'Dario'), (4, 'Elin'), (5, 'Felix'),
    (6, 'Greta'), (7, 'Hugo'), (8, 'Iris'), (9, 'Jonas'), (10, 'Kaia'), (11, 'Leon'), (12, 'Mira'), (13, 'Nils'),
    (14, 'Olga'), (15, 'Pavel'), (16, 'Rosa'), (17, 'Soren'), (18, 'Tilda'), (19, 'Viktor'), (20, 'Wren'),
    (21, 'Yara'), (22, 'Zeno');

CREATE TABLE last_names (id INT PRIMARY KEY, name VARCHAR(40) NOT NULL);
INSERT INTO last_names VALUES (0, 'Ashgrove'), (1, 'Brindle'), (2, 'Dunmore'), (3, 'Eastwick'), (4, 'Fairlie'),
    (5, 'Greenhollow'), (6, 'Hartwell'), (7, 'Ivybridge'), (8, 'Juniper'), (9, 'Kestrel'), (10, 'Larkspur'),
    (11, 'Mossfield'), (12, 'Northcote'), (13, 'Oakhurst'), (14, 'Pembrook'), (15, 'Quillon'), (16, 'Redfern'),
    (17, 'Stonebridge'), (18, 'Thornby');

CREATE TABLE cities (id INT PRIMARY KEY, name VARCHAR(40) NOT NULL, country CHAR(2) NOT NULL);
INSERT INTO cities VALUES (0, 'Brno', 'CZ'), (1, 'Graz', 'AT'), (2, 'Leipzig', 'DE'), (3, 'Kraków', 'PL'),
    (4, 'Bratislava', 'SK'), (5, 'Lyon', 'FR'), (6, 'Utrecht', 'NL'), (7, 'Porto', 'PT');

CREATE TABLE product_kinds (id INT PRIMARY KEY, name VARCHAR(40) NOT NULL, category VARCHAR(40) NOT NULL);
INSERT INTO product_kinds VALUES (0, 'camping mug', 'Outdoor'), (1, 'linen apron', 'Kitchen'),
    (2, 'cast iron skillet', 'Kitchen'), (3, 'wool blanket', 'Home'), (4, 'trail backpack', 'Outdoor'),
    (5, 'ceramic teapot', 'Kitchen'), (6, 'desk lamp', 'Home'), (7, 'rain jacket', 'Clothing'),
    (8, 'merino socks', 'Clothing'), (9, 'water bottle', 'Outdoor'), (10, 'chef knife', 'Kitchen'),
    (11, 'plant pot', 'Garden'), (12, 'garden gloves', 'Garden'), (13, 'notebook', 'Office');

CREATE TABLE product_styles (id INT PRIMARY KEY, name VARCHAR(40) NOT NULL);
INSERT INTO product_styles VALUES (0, 'Fjord'), (1, 'Ember'), (2, 'Meadow'), (3, 'Slate'), (4, 'Haven'),
    (5, 'Willow'), (6, 'Dune'), (7, 'Alder'), (8, 'Cobalt'), (9, 'Saffron');

CREATE TABLE customers (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    first_name VARCHAR(60) NOT NULL,
    last_name VARCHAR(60) NOT NULL,
    email VARCHAR(190) NOT NULL,
    city VARCHAR(60) NOT NULL,
    country CHAR(2) NOT NULL,
    created_at DATETIME NOT NULL,
    UNIQUE KEY customers_email (email)
) ENGINE = InnoDB;

CREATE TABLE products (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    sku VARCHAR(32) NOT NULL,
    name VARCHAR(160) NOT NULL,
    category VARCHAR(40) NOT NULL,
    price DECIMAL(10, 2) NOT NULL,
    stock INT UNSIGNED NOT NULL,
    UNIQUE KEY products_sku (sku)
) ENGINE = InnoDB;

CREATE TABLE orders (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    number VARCHAR(20) NOT NULL,
    customer_id INT UNSIGNED NOT NULL,
    status ENUM('new', 'paid', 'shipped', 'delivered', 'cancelled') NOT NULL,
    total DECIMAL(10, 2) NOT NULL DEFAULT 0,
    created_at DATETIME NOT NULL,
    UNIQUE KEY orders_number (number),
    KEY orders_created_at (created_at),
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

CREATE TABLE invoices (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    number VARCHAR(20) NOT NULL,
    order_id INT UNSIGNED NOT NULL,
    issued_at DATE NOT NULL,
    due_at DATE NOT NULL,
    amount DECIMAL(10, 2) NOT NULL,
    paid_at DATE NULL,
    UNIQUE KEY invoices_number (number),
    CONSTRAINT invoices_order FOREIGN KEY (order_id) REFERENCES orders (id)
) ENGINE = InnoDB;

INSERT INTO customers (first_name, last_name, email, city, country, created_at)
SELECT f.name, l.name,
    LOWER(CONCAT(f.name, '.', l.name, IF(seq > 437, seq, ''), '@example.test')),
    c.name, c.country,
    '2023-01-05 08:00:00' + INTERVAL seq * 97 MINUTE
FROM seq_1_to_6000
JOIN first_names f ON f.id = seq % 23
JOIN last_names l ON l.id = seq % 19
JOIN cities c ON c.id = seq % 8;

INSERT INTO products (sku, name, category, price, stock)
SELECT CONCAT('FH-', LPAD(seq, 4, '0')), CONCAT(s.name, ' ', k.name), k.category,
    ROUND(9.90 + (seq * 37) % 140 + 0.9, 2), (seq * 13) % 240
FROM seq_1_to_140
JOIN product_kinds k ON k.id = seq % 14
JOIN product_styles s ON s.id = seq % 10;

INSERT INTO orders (number, customer_id, status, total, created_at)
SELECT CONCAT('2024-', LPAD(seq, 6, '0')), 1 + (seq * 7919) % 6000,
    ELT(1 + (seq * 3) % 10, 'delivered', 'delivered', 'shipped', 'paid', 'delivered', 'new', 'delivered', 'shipped',
        'cancelled', 'delivered'),
    0, '2024-01-01 07:00:00' + INTERVAL seq * 11 MINUTE
FROM seq_1_to_48000;

INSERT INTO order_items (order_id, line, product_id, quantity, unit_price)
SELECT o.id, l.seq, p.id, 1 + (o.id + l.seq) % 3, p.price
FROM orders o
JOIN seq_1_to_3 l ON l.seq <= 1 + o.id % 3
JOIN products p ON p.id = 1 + (o.id * 31 + l.seq * 17) % 140;

UPDATE orders o SET total = (SELECT SUM(quantity * unit_price) FROM order_items i WHERE i.order_id = o.id);

INSERT INTO invoices (number, order_id, issued_at, due_at, amount, paid_at)
SELECT CONCAT('INV-', LPAD(id, 6, '0')), id, DATE(created_at), DATE(created_at) + INTERVAL 14 DAY, total,
    IF(status IN ('new', 'paid') AND id % 3 = 0, NULL, DATE(created_at) + INTERVAL (id % 12) DAY)
FROM orders
WHERE status <> 'cancelled';

CREATE VIEW unpaid_invoices AS
SELECT i.number, o.number AS order_number, i.amount, i.due_at
FROM invoices i JOIN orders o ON o.id = i.order_id
WHERE i.paid_at IS NULL;

DROP TABLE first_names, last_names, cities, product_kinds, product_styles;

CREATE TABLE doctrine_migration_versions (
    version VARCHAR(191) NOT NULL PRIMARY KEY,
    executed_at DATETIME NULL,
    execution_time INT NULL
) ENGINE = InnoDB;

INSERT INTO doctrine_migration_versions VALUES
    ('DoctrineMigrations\\Version20240105090000', '2024-01-05 09:00:00', 412),
    ('DoctrineMigrations\\Version20240312141500', '2024-03-12 14:15:00', 96);

CREATE DATABASE IF NOT EXISTS shop_test CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE TABLE shop_test.customers LIKE shop.customers;
INSERT INTO shop_test.customers SELECT * FROM shop.customers WHERE id <= 200;
CREATE TABLE shop_test.products LIKE shop.products;
INSERT INTO shop_test.products SELECT * FROM shop.products;

CREATE DATABASE IF NOT EXISTS analytics CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE TABLE analytics.daily_sales (
    day DATE NOT NULL PRIMARY KEY,
    orders INT UNSIGNED NOT NULL,
    revenue DECIMAL(12, 2) NOT NULL
) ENGINE = InnoDB;
INSERT INTO analytics.daily_sales
SELECT DATE(created_at), COUNT(*), SUM(total) FROM shop.orders WHERE status <> 'cancelled' GROUP BY DATE(created_at);
