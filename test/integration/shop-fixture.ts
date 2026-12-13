// Fixture for refs across re-renders, shared by the Chrome and Firefox suites:
// a shop list with two identical "Add to cart" buttons in different cards,
// re-rendered from scratch by render() the way an SPA replaces its DOM, and
// a form with a placeholder. Clicks are recorded in window.cart.
export const SHOP_PAGE = `<!doctype html>
<title>Shop</title>
<main>
  <h1>Shop</h1>
  <ul id="list"></ul>
  <form aria-label="Newsletter">
    <input aria-label="Email" placeholder="you@example.com">
    <button type="button">Subscribe</button>
  </form>
</main>
<script>
  window.cart = [];
  window.products = [["blue", "Blue mug", "$12"], ["red", "Red mug", "$9"]];
  window.render = () => {
    const list = document.getElementById("list");
    list.replaceChildren(...products.map(([id, name, price]) => {
      const li = document.createElement("li");
      li.innerHTML = "<h3>" + name + "</h3><span>" + price + "</span> <button type=button>Add to cart</button>";
      li.querySelector("button").addEventListener("click", () => cart.push(id));
      return li;
    }));
  };
  render();
</script>`;
