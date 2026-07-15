// ── Multi-select dropdown component ──────────────────────
// Works on the .multi-select markup in popup.html.
// Modes: multi (default), single (container._singleSelect = true).
// In single mode with `required`, the current value can't be deselected.

const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

function escHtml(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function escAttr(s) {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
}

export function closeAllDropdowns() {
  $$(".multi-select").forEach((ms) => ms.classList.remove("open"));
}

export function initMultiSelect(container, { options, selected, onChange, placeholder, required = false }) {
  const header = container.querySelector(".ms-header");
  const label = container.querySelector(".ms-label");
  const optionsEl = container.querySelector(".ms-options");
  const searchInput = container.querySelector(".ms-search");

  let allOptions = options;
  let searchTerm = "";

  function updateLabel() {
    if (selected.length === 0) {
      label.textContent = placeholder;
    } else if (selected.length <= 2) {
      label.textContent = selected
        .map((v) => allOptions.find((o) => o.value === v)?.label || v)
        .join(", ");
    } else {
      label.textContent = `${selected.length} selected`;
    }
  }

  function renderOptions() {
    const list = searchTerm
      ? allOptions.filter((o) => o.label.toLowerCase().includes(searchTerm.toLowerCase()))
      : allOptions;

    optionsEl.innerHTML = list
      .map((o) => {
        const sel = selected.includes(o.value) ? "selected" : "";
        return `<div class="ms-option ${sel}" data-value="${escAttr(o.value)}">
          <span class="ms-check">✓</span>
          <span class="ms-option-label">${escHtml(o.label)}</span>
        </div>`;
      })
      .join("");
  }

  function refresh() {
    updateLabel();
    renderOptions();
  }

  header.addEventListener("click", (e) => {
    e.stopPropagation();
    const wasOpen = container.classList.contains("open");
    closeAllDropdowns();
    if (!wasOpen) {
      container.classList.add("open");
      if (searchInput) {
        searchInput.value = "";
        searchTerm = "";
        renderOptions();
        setTimeout(() => searchInput.focus(), 0);
      }
    }
  });

  if (searchInput) {
    searchInput.addEventListener("input", (e) => {
      searchTerm = e.target.value;
      renderOptions();
    });
    searchInput.addEventListener("click", (e) => e.stopPropagation());
  }

  optionsEl.addEventListener("click", (e) => {
    e.stopPropagation();
    const opt = e.target.closest(".ms-option");
    if (!opt) return;
    const value = opt.dataset.value;

    if (container._singleSelect) {
      const already = selected.includes(value);
      if (already && required) {
        container.classList.remove("open");
        return;
      }
      selected.length = 0;
      if (!already) selected.push(value);
      refresh();
      onChange(selected);
      container.classList.remove("open");
      return;
    }

    const idx = selected.indexOf(value);
    idx >= 0 ? selected.splice(idx, 1) : selected.push(value);
    refresh();
    onChange(selected);
  });

  container._ms = {
    // Replace the option list, dropping selections that no longer exist.
    setOptions(newOpts) {
      allOptions = newOpts;
      const valid = new Set(newOpts.map((o) => o.value));
      for (let i = selected.length - 1; i >= 0; i--) {
        if (!valid.has(selected[i])) selected.splice(i, 1);
      }
      refresh();
    },
    refresh,
  };

  refresh();
}
