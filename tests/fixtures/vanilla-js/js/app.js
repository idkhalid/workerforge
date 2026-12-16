import { formatCount } from "./utils.js";

let count = Number(window.localStorage.getItem("edge_count") || "0");
const display = document.getElementById("count-display");
const button = document.getElementById("increment-btn");

function render() {
  if (display) {
    display.textContent = formatCount(count);
  }
}

if (button) {
  button.addEventListener("click", () => {
    count += 1;
    window.localStorage.setItem("edge_count", String(count));
    render();
  });
}

render();
