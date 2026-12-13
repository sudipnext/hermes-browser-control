// A sign-up form for batch tests, shared by the Chrome and Firefox suites:
// text fields, a select, radios, a checkbox and a submit that records the
// values in window.submitted and shows "Welcome, <name>"; "Clear form" asks
// confirm() first; "Finish later" navigates to /done.
export const FORM_PAGE = `<!doctype html>
<title>Sign up</title>
<main>
  <h1>Create an account</h1>
  <form id="signup" aria-label="Sign up">
    <label>Full name <input id="name" autocomplete="off"></label>
    <label>Email <input id="email" type="email" autocomplete="off"></label>
    <label>Country
      <select id="country"><option value="">Choose</option><option value="np">Nepal</option><option value="in">India</option></select>
    </label>
    <fieldset><legend>Plan</legend>
      <label><input type="radio" name="plan" value="free" checked> Free</label>
      <label><input type="radio" name="plan" value="pro"> Pro</label>
    </fieldset>
    <label><input type="checkbox" id="terms"> I accept the terms</label>
    <button id="submit">Create account</button>
  </form>
  <p id="out" role="status"></p>
  <button id="reset" onclick="if (confirm('Clear the form?')) signup.reset(); window.resetDone = true">Clear form</button>
  <a href="/done">Finish later</a>
</main>
<script>
  window.submitted = null;
  window.resetDone = false;
  signup.addEventListener("submit", (e) => {
    e.preventDefault();
    window.submitted = {
      name: document.getElementById("name").value,
      email: email.value,
      country: country.value,
      plan: signup.plan.value,
      terms: terms.checked,
    };
    out.textContent = "Welcome, " + window.submitted.name;
  });
</script>`;
