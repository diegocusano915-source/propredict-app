/* ProPredict premium count-up stats. Values live in the HTML (correct with
   no JS); this only animates them in when scrolled into view. */
(function () {
  var els = document.querySelectorAll("[data-count]");
  if (!els.length) return;
  var reduced = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  function run(el) {
    var target = parseInt(el.getAttribute("data-count"), 10);
    if (isNaN(target) || reduced) { el.textContent = target; return; }
    var n = 0, step = Math.max(1, Math.ceil(target / 40));
    var timer = setInterval(function () {
      n += step;
      if (n >= target) { n = target; clearInterval(timer); }
      el.textContent = n;
    }, 30);
  }
  if (!("IntersectionObserver" in window)) {
    Array.prototype.forEach.call(els, run);
    return;
  }
  var io = new IntersectionObserver(function (entries) {
    entries.forEach(function (e) {
      if (e.isIntersecting) { run(e.target); io.unobserve(e.target); }
    });
  }, { threshold: 0.4 });
  Array.prototype.forEach.call(els, function (el) { io.observe(el); });
})();
