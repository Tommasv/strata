-- Synthetic sample data only (made-up people and companies), written in the style of mysqldump 8.4.
-- MySQL dump 10.13  Distrib 8.4.3, for Linux (x86_64)
--
-- Host: localhost    Database: shop
-- ------------------------------------------------------
-- Server version	8.4.3

/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */;
/*!40101 SET @OLD_CHARACTER_SET_RESULTS=@@CHARACTER_SET_RESULTS */;
/*!40101 SET @OLD_COLLATION_CONNECTION=@@COLLATION_CONNECTION */;
/*!50503 SET NAMES utf8mb4 */;
/*!40103 SET @OLD_TIME_ZONE=@@TIME_ZONE */;
/*!40103 SET TIME_ZONE='+00:00' */;
/*!40014 SET @OLD_UNIQUE_CHECKS=@@UNIQUE_CHECKS, UNIQUE_CHECKS=0 */;
/*!40014 SET @OLD_FOREIGN_KEY_CHECKS=@@FOREIGN_KEY_CHECKS, FOREIGN_KEY_CHECKS=0 */;
/*!40101 SET @OLD_SQL_MODE=@@SQL_MODE, SQL_MODE='NO_AUTO_VALUE_ON_ZERO' */;
/*!40111 SET @OLD_SQL_NOTES=@@SQL_NOTES, SQL_NOTES=0 */;
SET @MYSQLDUMP_TEMP_LOG_BIN = @@SESSION.SQL_LOG_BIN;
SET @@SESSION.SQL_LOG_BIN= 0;

--
-- GTID state at the beginning of the backup
--

SET @@GLOBAL.GTID_PURGED=/*!80000 '+'*/ '3e11fa47-71ca-11e1-9e33-c80aa9429562:1-42';

--
-- Table structure for table `companies`
--

DROP TABLE IF EXISTS `companies`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `companies` (
  `id` int unsigned NOT NULL AUTO_INCREMENT,
  `name` varchar(120) COLLATE utf8mb4_0900_ai_ci NOT NULL,
  `ico` char(8) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `dic` varchar(12) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `bank_account` varchar(30) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `iban` varchar(34) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `companies_ico` (`ico`)
) ENGINE=InnoDB AUTO_INCREMENT=4 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

LOCK TABLES `companies` WRITE;
/*!40000 ALTER TABLE `companies` DISABLE KEYS */;
INSERT INTO `companies` VALUES (1,'Ukázka Dřevo s.r.o.','12345679','CZ12345679','19-2000145399/0800','CZ6508000000192000145399'),(2,'Testovací Pekárna a.s.','76543218','CZ76543218','2400123456/2010',NULL),(3,'Fiktivní Servis s.r.o.','11111119','CZ11111119',NULL,'CZ5508000000001234567899');
/*!40000 ALTER TABLE `companies` ENABLE KEYS */;
UNLOCK TABLES;

--
-- Table structure for table `customers`
--

DROP TABLE IF EXISTS `customers`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `customers` (
  `id` int unsigned NOT NULL AUTO_INCREMENT,
  `company_id` int unsigned DEFAULT NULL,
  `first_name` varchar(60) COLLATE utf8mb4_0900_ai_ci NOT NULL,
  `last_name` varchar(60) COLLATE utf8mb4_0900_ai_ci NOT NULL,
  `email` varchar(190) COLLATE utf8mb4_0900_ai_ci NOT NULL,
  `phone` varchar(20) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `street` varchar(120) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `city` varchar(80) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `zip` varchar(10) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `birth_date` date DEFAULT NULL,
  `password` varchar(255) COLLATE utf8mb4_0900_ai_ci NOT NULL,
  `api_token` char(40) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `contact` varchar(120) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `note` text COLLATE utf8mb4_0900_ai_ci,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `customers_email` (`email`),
  UNIQUE KEY `customers_token` (`api_token`),
  KEY `customers_company` (`company_id`),
  CONSTRAINT `customers_company` FOREIGN KEY (`company_id`) REFERENCES `companies` (`id`)
) ENGINE=InnoDB AUTO_INCREMENT=7 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

LOCK TABLES `customers` WRITE;
/*!40000 ALTER TABLE `customers` DISABLE KEYS */;
INSERT INTO `customers` VALUES (1,1,'Alena','Vymyšlená','alena.vymyslena@demo-mail.test','+420 601 111 222','Smyšlená 12','Brno','602 00','1985-03-14','$2y$10$abcdefghijklmnopqrstuuJ1nq2bXbS3m1zV0vH9c8kQ7wE6rT5yO','4f9a1c2b3d4e5f60718293a4b5c6d7e8f9a0b1c2','alena.vymyslena@demo-mail.test','Volat po 16:00 na +420 601 111 222','2025-01-02 10:00:00'),(2,1,'Bohumil','Neexistující','BOHUMIL.N@demo-mail.test','601111333','Fiktivní 7','Praha','110 00','1979-11-02','$2y$10$bcdefghijklmnopqrstuvuJ1nq2bXbS3m1zV0vH9c8kQ7wE6rT5yO','5a0b2d3c4e5f6071829304a5b6c7d8e9f0a1b2c3','601111333',NULL,'2025-01-03 11:00:00'),(3,2,'Cecílie','Testová','cecilie@demo-mail.test','00420 602 222 333','Ukázková 1','Ostrava','702 00',NULL,'$2y$10$cdefghijklmnopqrstuvwuJ1nq2bXbS3m1zV0vH9c8kQ7wE6rT5yO',NULL,NULL,'','2025-01-04 12:00:00'),(4,NULL,'Alena','Vymyšlená','alena.v2@demo-mail.test','+420 601 111 222','Smyšlená 12','Brno','60200',NULL,'$2y$10$defghijklmnopqrstuvwxuJ1nq2bXbS3m1zV0vH9c8kQ7wE6rT5yO','6b1c3e4d5f60718293a405b6c7d8e9f0a1b2c3d4',NULL,'Stejné jméno jako zákazník 1, jiný e-mail','2025-01-05 13:00:00'),(5,3,'David','Smyšlenec','david.smyslenec@demo-mail.test',NULL,NULL,NULL,NULL,'1990-07-21','$2y$10$efghijklmnopqrstuvwxyuJ1nq2bXbS3m1zV0vH9c8kQ7wE6rT5yO','7c2d4f5e60718293a4b516c7d8e9f0a1b2c3d4e5','david.smyslenec@demo-mail.test',NULL,'2025-01-06 14:00:00'),(6,NULL,'Eliška','Příkladová','eliska.prikladova@demo-mail.test','+420 777 000 111','Vzorová 99','Plzeň','301 00','2001-01-01','$2y$10$fghijklmnopqrstuvwxyzuJ1nq2bXbS3m1zV0vH9c8kQ7wE6rT5yO','8d3e5a6f718293a4b5c627d8e9f0a1b2c3d4e5f6','+420 777 000 111','IČO 12345679, účet 2400123456/2010','2025-01-07 15:00:00');
/*!40000 ALTER TABLE `customers` ENABLE KEYS */;
UNLOCK TABLES;

--
-- Table structure for table `orders`
--

DROP TABLE IF EXISTS `orders`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `orders` (
  `id` int unsigned NOT NULL AUTO_INCREMENT,
  `customer_id` int unsigned NOT NULL,
  `billing_name` varchar(120) COLLATE utf8mb4_0900_ai_ci NOT NULL,
  `billing_email` varchar(190) COLLATE utf8mb4_0900_ai_ci NOT NULL,
  `delivery_phone` varchar(20) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  `total` decimal(10,2) NOT NULL,
  `remote_addr` varchar(45) COLLATE utf8mb4_0900_ai_ci DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `orders_customer` (`customer_id`),
  CONSTRAINT `orders_customer` FOREIGN KEY (`customer_id`) REFERENCES `customers` (`id`)
) ENGINE=InnoDB AUTO_INCREMENT=5 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

LOCK TABLES `orders` WRITE;
/*!40000 ALTER TABLE `orders` DISABLE KEYS */;
INSERT INTO `orders` VALUES (1,1,'Alena Vymyšlená','Alena.Vymyslena@demo-mail.test','601111222',1299.00,'192.0.2.10'),(2,2,'Bohumil Neexistující','bohumil.n@demo-mail.test','+420 601 111 333',450.50,'192.0.2.11'),(3,1,'Alena Vymyšlená','alena.vymyslena@demo-mail.test',NULL,99.90,'2001:db8::1'),(4,6,'Eliška Příkladová','eliska.prikladova@demo-mail.test','+420777000111',15000.00,NULL);
/*!40000 ALTER TABLE `orders` ENABLE KEYS */;
UNLOCK TABLES;

--
-- Table structure for table `audit_log`
--

DROP TABLE IF EXISTS `audit_log`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `audit_log` (
  `id` int unsigned NOT NULL AUTO_INCREMENT,
  `entity` varchar(40) COLLATE utf8mb4_0900_ai_ci NOT NULL,
  `payload` json DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB AUTO_INCREMENT=3 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

LOCK TABLES `audit_log` WRITE;
/*!40000 ALTER TABLE `audit_log` DISABLE KEYS */;
INSERT INTO `audit_log` VALUES (1,'customer','{\"email\": \"alena.vymyslena@demo-mail.test\", \"phone\": \"+420 601 111 222\"}','2025-01-02 10:00:00'),(2,'customer','{\"email\": \"cecilie@demo-mail.test\"}','2025-01-04 12:00:00');
/*!40000 ALTER TABLE `audit_log` ENABLE KEYS */;
UNLOCK TABLES;
/*!50003 SET @saved_cs_client      = @@character_set_client */ ;
/*!50003 SET @saved_cs_results     = @@character_set_results */ ;
/*!50003 SET @saved_col_connection = @@collation_connection */ ;
/*!50003 SET character_set_client  = utf8mb4 */ ;
/*!50003 SET character_set_results = utf8mb4 */ ;
/*!50003 SET collation_connection  = utf8mb4_0900_ai_ci */ ;
/*!50003 SET @saved_sql_mode       = @@sql_mode */ ;
/*!50003 SET sql_mode              = 'ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION' */ ;
DELIMITER ;;
/*!50003 CREATE*/ /*!50017 DEFINER=`app`@`%`*/ /*!50003 TRIGGER `customers_audit` AFTER UPDATE ON `customers` FOR EACH ROW INSERT INTO audit_log (entity, payload) VALUES ('customer', JSON_OBJECT('email', OLD.email, 'phone', OLD.phone)) */;;
DELIMITER ;
/*!50003 SET sql_mode              = @saved_sql_mode */ ;
/*!50003 SET character_set_client  = @saved_cs_client */ ;
/*!50003 SET character_set_results = @saved_cs_results */ ;
/*!50003 SET collation_connection  = @saved_col_connection */ ;
SET @@SESSION.SQL_LOG_BIN = @MYSQLDUMP_TEMP_LOG_BIN;
/*!40103 SET TIME_ZONE=@OLD_TIME_ZONE */;

/*!40101 SET SQL_MODE=@OLD_SQL_MODE */;
/*!40014 SET FOREIGN_KEY_CHECKS=@OLD_FOREIGN_KEY_CHECKS */;
/*!40014 SET UNIQUE_CHECKS=@OLD_UNIQUE_CHECKS */;
/*!40101 SET CHARACTER_SET_CLIENT=@OLD_CHARACTER_SET_CLIENT */;
/*!40101 SET CHARACTER_SET_RESULTS=@OLD_CHARACTER_SET_RESULTS */;
/*!40101 SET COLLATION_CONNECTION=@OLD_COLLATION_CONNECTION */;
/*!40111 SET SQL_NOTES=@OLD_SQL_NOTES */;

-- Dump completed on 2026-12-08 17:00:00
