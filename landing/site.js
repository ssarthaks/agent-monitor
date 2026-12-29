/* Every page: the dropdowns of the header, the menu of small screens and the copy buttons. */
(() => {
  const nav = document.querySelector(".header-nav");
  const groups = [...nav.querySelectorAll(":scope > ul > li")];
  const highlight = nav.querySelector(".header-highlight");
  const card = nav.querySelector(".header-card");

  // Long enough to cross a gap or pass over a neighbour without the panel jumping.
  const OPEN_DELAY = 70;
  const CLOSE_DELAY = 180;
  let open = -1;
  let timer;

  const parts = (index) => ({
    button: groups[index].querySelector("button"),
    panel: groups[index].querySelector(".header-panel"),
  });

  const setOpen = (index) => {
    if (open >= 0) {
      const { button, panel } = parts(open);
      button.setAttribute("aria-expanded", "false");
      panel.dataset.open = "false";
      panel.inert = true;
    }
    if (index >= 0) {
      const { button, panel } = parts(index);
      button.setAttribute("aria-expanded", "true");
      panel.dataset.open = "true";
      panel.inert = false;
    }
    highlight.dataset.open = card.dataset.open = String(index >= 0);
    open = index;
  };

  const close = () => {
    clearTimeout(timer);
    setOpen(-1);
  };

  const show = (index) => {
    clearTimeout(timer);
    const group = groups[index];
    const { panel } = parts(index);
    const links = panel.querySelector("ul");
    // Open already: the card moves to the new panel instead of appearing there.
    const motion = open >= 0 ? "header-glide" : "header-fade";
    highlight.className = `header-highlight ${motion}`;
    card.className = `header-card ${motion}`;
    Object.assign(highlight.style, { left: `${group.offsetLeft}px`, width: `${group.offsetWidth}px` });
    Object.assign(card.style, {
      left: `${group.offsetLeft + panel.offsetLeft + links.offsetLeft}px`,
      top: `${group.offsetTop + panel.offsetTop + links.offsetTop}px`,
      width: `${links.offsetWidth}px`,
      height: `${links.offsetHeight}px`,
    });
    setOpen(index);
  };

  const later = (action, delay) => {
    clearTimeout(timer);
    timer = setTimeout(action, delay);
  };

  groups.forEach((group, index) => {
    const { button, panel } = parts(index);
    button.addEventListener("click", (event) => {
      // A mouse has opened the panel by hovering already; its click must not close it again.
      const hovering = event.detail > 0 && button.matches(":hover") && matchMedia("(hover: hover)").matches;
      if (open === index && !hovering) close();
      else show(index);
    });
    button.addEventListener("pointerenter", (event) => {
      if (event.pointerType === "mouse" && open !== index) later(() => show(index), OPEN_DELAY);
    });
    panel.addEventListener("click", (event) => {
      if (event.target.closest("a")) close();
    });
  });
  nav.addEventListener("pointerenter", () => clearTimeout(timer));
  nav.addEventListener("pointerleave", (event) => {
    if (event.pointerType === "mouse") later(close, CLOSE_DELAY);
  });
  nav.addEventListener("focusout", (event) => {
    if (open < 0 || !event.relatedTarget) return;
    if (!groups[open].contains(event.relatedTarget)) close();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || open < 0) return;
    if (groups[open].contains(document.activeElement)) parts(open).button.focus();
    close();
  });
  document.addEventListener("pointerdown", (event) => {
    if (open >= 0 && !nav.contains(event.target)) close();
  });

  /* The menu slides in and out: data-shown moves it, and it closes once it is off the screen. */
  const menu = document.querySelector(".site-menu");
  const closeMenu = async () => {
    if (!menu.open || menu.dataset.shown === undefined) return;
    delete menu.dataset.shown;
    await Promise.allSettled(menu.getAnimations().map((animation) => animation.finished));
    menu.close();
  };
  document.querySelector(".header-menu").addEventListener("click", () => {
    menu.showModal();
    // Drawn once off the screen, so that there is something to slide in from.
    menu.getBoundingClientRect();
    menu.dataset.shown = "";
  });
  menu.addEventListener("click", (event) => {
    if (event.target === menu || event.target.closest("button")) {
      void closeMenu();
      return;
    }
    const link = event.target.closest("a");
    if (!link || link.pathname !== location.pathname || !link.hash) return;
    // A section of this page: the menu leaves first, or the page behind it can't scroll.
    event.preventDefault();
    void closeMenu().then(() => {
      location.hash = "";
      location.hash = link.hash;
    });
  });
  menu.addEventListener("cancel", (event) => {
    event.preventDefault();
    void closeMenu();
  });
  menu.addEventListener("close", () => delete menu.dataset.shown);

  /* <button data-copy="text"> or <button data-copy-from="id of the element with the text"> */
  document.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-copy], [data-copy-from]");
    if (!button) return;
    const label = button.querySelector("span");
    const from = button.dataset.copyFrom;
    let said = "Copied";
    try {
      await navigator.clipboard.writeText(from ? document.getElementById(from).textContent : button.dataset.copy);
    } catch {
      said = "Failed";
    }
    label.textContent = said;
    setTimeout(() => {
      label.textContent = "Copy";
    }, 2000);
  });
})();
