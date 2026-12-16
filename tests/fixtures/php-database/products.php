<?php
header("Content-Type: application/json");

$pdo = new PDO("mysql:host=127.0.0.1;dbname=catalog", "shop_user", "shop_secret_pass");
$category = isset($_GET["category"]) ? $_GET["category"] : "all";

$stmt = $pdo->prepare("SELECT id, sku, title, price_cents FROM products WHERE sku LIKE :prefix");
$stmt->execute([":prefix" => $category . "%"]);
$rows = $stmt->fetchAll(PDO::FETCH_ASSOC);

echo json_encode([
  "items" => $rows
]);
