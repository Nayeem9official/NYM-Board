/**
 * Safe DOM creation helper. Text values always use textContent rather than
 * innerHTML to prevent injection from untrusted board titles or user input.
 */
export function el(tag, options = {}, children = []) {
  const node = document.createElement(tag);

  if (options.className) {
    node.className = options.className;
  }

  if (options.id) {
    node.id = options.id;
  }

  if (options.text !== undefined) {
    node.textContent = String(options.text);
  }

  if (options.attrs) {
    for (const [key, value] of Object.entries(options.attrs)) {
      if (value === undefined || value === null || value === false) {
        continue;
      }
      node.setAttribute(key, value === true ? '' : String(value));
    }
  }

  if (options.dataset) {
    for (const [key, value] of Object.entries(options.dataset)) {
      if (value !== undefined && value !== null) {
        node.dataset[key] = String(value);
      }
    }
  }

  if (options.events) {
    for (const [eventName, handler] of Object.entries(options.events)) {
      node.addEventListener(eventName, handler);
    }
  }

  for (const child of children) {
    if (child === null || child === undefined || child === false) {
      continue;
    }
    node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }

  return node;
}

export function clearChildren(node) {
  while (node.firstChild) {
    node.removeChild(node.firstChild);
  }
}
