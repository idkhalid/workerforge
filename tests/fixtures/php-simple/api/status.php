<?php
header("Content-Type: application/json");
header("X-Powered-By: WorkerForge");

$topic = isset($_GET["topic"]) ? $_GET["topic"] : "general";
$method = $_SERVER["REQUEST_METHOD"];

if ($method === "POST") {
  $author = isset($_POST["author"]) ? $_POST["author"] : "anonymous";
  echo json_encode([
    "ok" => true,
    "mode" => "write",
    "topic" => $topic,
    "author" => $author
  ]);
} else {
  echo json_encode([
    "ok" => true,
    "mode" => "read",
    "topic" => $topic
  ]);
}
