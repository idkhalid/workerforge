<?php
function formatGreeting($visitor) {
  if ($visitor === "") {
    return "Hello, Cloudflare Worker guest!";
  }
  return "Welcome, " . $visitor . "!";
}

$name = isset($_GET["name"]) ? $_GET["name"] : "";
$method = $_SERVER["REQUEST_METHOD"];
$message = formatGreeting($name);
?>
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>PHP Simple Greeting</title>
</head>
<body>
  <h1><?php echo $message; ?></h1>
  <p>Method: <?php echo $method; ?></p>
</body>
</html>
