<?php
session_start();

if ($_SERVER["REQUEST_METHOD"] === "POST") {
  $user = isset($_POST["username"]) ? $_POST["username"] : "";
  if ($user !== "") {
    $_SESSION["authenticated_user"] = $user;
  }
}

$currentUser = isset($_SESSION["authenticated_user"]) ? $_SESSION["authenticated_user"] : "guest";
header("Content-Type: application/json");
echo json_encode([
  "user" => $currentUser
]);
