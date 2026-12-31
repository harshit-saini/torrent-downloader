import { el, icon } from "./dom.js";

export type MenuItem = {
  label: string;
  /** The current value, shown on the right. */
  value?: string;
  /** Set for one of several choices, or for an on and off setting. */
  checked?: boolean;
  /** Opens another page if it returns one. */
  select: () => MenuPage | void;
};

export type MenuPage = { title: string; items: MenuItem[] };

/** The settings menu: a stack of pages that works with a pointer and with the arrow keys. */
export class Menu {
  readonly element = el("div", "hlsp-menu", { hidden: true });
  private pages: (() => MenuPage)[] = [];

  constructor(private onClose: () => void) {
    this.element.addEventListener("keydown", (event) => this.onKey(event));
  }

  get isOpen() {
    return !this.element.hidden;
  }

  open(page: () => MenuPage) {
    this.pages = [page];
    this.element.hidden = false;
    this.render();
  }

  close() {
    if (!this.isOpen) return;
    const hadFocus = this.element.contains(document.activeElement);
    this.element.hidden = true;
    this.element.replaceChildren();
    if (hadFocus) this.onClose();
  }

  private back() {
    this.pages.pop();
    if (this.pages.length) this.render();
    else this.close();
  }

  private render(focusIndex?: number) {
    const page = this.pages[this.pages.length - 1]();
    const list = el("div", "", { role: "menu", "aria-label": page.title });
    page.items.forEach((item, index) => {
      const isChoice = item.checked !== undefined;
      const button = el(
        "button",
        "hlsp-menu-item",
        { type: "button", role: isChoice ? "menuitemradio" : "menuitem", "aria-checked": isChoice ? String(item.checked) : undefined },
        el("span", "", {}, item.label),
      );
      if (item.value) button.append(el("span", "hlsp-menu-value", {}, item.value));
      button.addEventListener("click", () => {
        const next = item.select();
        if (next) {
          this.pages.push(() => next);
          this.render();
        } else if (this.pages.length > 1) {
          this.back();
        } else {
          this.render(index);
        }
      });
      list.append(button);
    });
    this.element.replaceChildren(list);
    if (this.pages.length > 1) {
      const back = el("button", "hlsp-menu-back", { type: "button" }, icon("previous"), page.title);
      back.addEventListener("click", () => this.back());
      this.element.prepend(back);
    }
    const items = this.items();
    const checked = items.find((item) => item.getAttribute("aria-checked") === "true");
    const target = focusIndex !== undefined ? list.children[focusIndex] : (checked ?? list.children[0]);
    (target as HTMLElement | undefined)?.focus();
  }

  private items() {
    return [...this.element.querySelectorAll<HTMLElement>("button")];
  }

  private onKey(event: KeyboardEvent) {
    const items = this.items();
    const index = items.indexOf(document.activeElement as HTMLElement);
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (step) items[(index + step + items.length) % items.length]?.focus();
    else if (event.key === "Escape") this.close();
    else if (event.key === "ArrowLeft") this.back();
    else if (event.key === "ArrowRight") items[index]?.click();
    else if (event.key !== "Enter" && event.key !== " ") return;
    else return event.stopPropagation();
    event.preventDefault();
    event.stopPropagation();
  }
}
