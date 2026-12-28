import { parse } from 'react-native-svg';
import { inlineStyles } from 'react-native-svg/css';

const XML = `<svg viewBox="0 0 10 10">
  <style>.a { fill: #ff0000 } path + rect { fill: #00ff00 } #c { fill: #0000ff }</style>
  <path id="a" class="a" d="M0 0h1v1z" />
  <rect id="b" width="1" height="1" />
  <path id="c" class="a" d="M0 0h1v1z" />
  <circle id="d" r="1" />
</svg>`;

describe('react-native-svg/css with the css-select 7 override', () => {
  it('applies class, sibling and id selectors by specificity', () => {
    const fills: [unknown, unknown][] = [];
    parse(XML, (root) => {
      const styled = inlineStyles(root);
      for (const child of styled.children) {
        if (typeof child === 'object' && child.tag !== 'style') {
          fills.push([child.props.id, child.style?.fill]);
        }
      }
      return styled;
    });

    expect(fills).toEqual([
      ['a', '#ff0000'],
      ['b', '#00ff00'],
      ['c', '#0000ff'],
      ['d', undefined],
    ]);
  });
});
