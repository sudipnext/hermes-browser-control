// Fixture for refs across re-renders, shared by the Chrome and Firefox suites:
// a shop list with two identical "Add to cart" buttons in different cards,
// re-rendered from scratch by render() the way an SPA replaces its DOM, and
// a form with a placeholder, a contenteditable message editor (labelled like
// the one in bench/fixtures/form.html) and a disabled
// button. cover() lays a cookie banner over the page. Clicks are recorded in
// window.cart, the editor's input events in window.edits.
export const SHOP_PAGE = `<!doctype html>
<title>Shop</title>
<main>
  <h1>Shop</h1>
  <ul id="list"></ul>
  <form aria-label="Newsletter">
    <input aria-label="Email" placeholder="you@example.com">
    <div id="message-label">Message</div>
    <div id="message" contenteditable="true" role="textbox" aria-multiline="true" aria-labelledby="message-label">Hi</div>
    <button type="button" onclick="cart.push('subscribe')">Subscribe</button>
    <button type="button" disabled>Unsubscribe</button>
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
  window.edits = [];
  document.getElementById("message").addEventListener("input", (e) => edits.push(e.inputType));
  window.cover = () => {
    const banner = document.createElement("div");
    banner.id = "banner";
    banner.textContent = "We use cookies";
    banner.style.cssText = "position:fixed;inset:0;background:rgba(0,0,0,.4);z-index:10";
    document.body.append(banner);
  };
</script>`;
