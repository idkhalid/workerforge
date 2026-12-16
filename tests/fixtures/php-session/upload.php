<?php
if (isset($_FILES["avatar"])) {
  $targetPath = "/var/www/uploads/" . basename($_FILES["avatar"]["name"]);
  move_uploaded_file($_FILES["avatar"]["tmp_name"], $targetPath);
  echo json_encode(["uploaded" => true, "path" => $targetPath]);
}
