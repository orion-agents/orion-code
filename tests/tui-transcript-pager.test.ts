import { TranscriptPager } from '../src/tui-ui/transcript-pager';
import type { TuiTranscriptRecord } from '../src/tui-ui/state';
import type { StyledRow } from '../src/tui-core/style';

function record(content: string, id = content): TuiTranscriptRecord {
  return { id, content, role: 'assistant', finalized: true, revision: 0 };
}

function layout(entry: TuiTranscriptRecord, width: number): StyledRow[] {
  const rows: StyledRow[] = [];
  for (let index = 0; index < entry.content.length; index += width) {
    rows.push([{ text: entry.content.slice(index, index + width), style: {} }]);
  }
  return rows;
}

function display(
  pager: TranscriptPager,
  records: readonly TuiTranscriptRecord[],
  width = 40,
  height = 3
): string[] {
  return pager.rows(records, width, height, layout).map(row => row.map(span => span.text).join(''));
}

describe('TranscriptPager', () => {
  it('follows until scrolled, pins the reading position when content arrives, and rejoins the tail', () => {
    const pager = new TranscriptPager();
    const history = ['one', 'two', 'three', 'four', 'five'].map(text => record(text));
    expect(display(pager, history)).toEqual(['three', 'four', 'five']);

    pager.page(-1);
    expect(display(pager, history)).toEqual(['one', 'two', 'three']);
    expect(pager.isFollowing).toBe(false);

    const continued = [...history, record('six')];
    expect(display(pager, continued)).toEqual(['one', 'two', 'three']);
    pager.page(1);
    expect(display(pager, continued)).toEqual(['three', 'four', 'five']);
    expect(pager.isFollowing).toBe(false);

    pager.scroll(1);
    expect(display(pager, continued)).toEqual(['four', 'five', 'six']);
    expect(pager.isFollowing).toBe(true);
  });

  it('uses the same record and approximate passage through consecutive reflows', () => {
    const pager = new TranscriptPager();
    const source = [record('past'), record('abcdefGHIJKL', 'long'), record('end')];
    expect(display(pager, source, 3, 2)).toEqual(['JKL', 'end']);
    pager.scroll(-1);
    expect(display(pager, source, 3, 2)).toEqual(['GHI', 'JKL']);
    expect(display(pager, source, 6, 2)).toEqual(['GHIJKL', 'end']);
    expect(display(pager, [record('earlier'), ...source, record('new')], 3, 2)).toEqual([
      'GHI',
      'JKL',
    ]);
    const streaming = [source[0], record('abcdefGHIJKLMNOPQRSTUVWXYZ', 'long'), source[2]];
    expect(display(pager, streaming, 6, 2)).toEqual(['GHIJKL', 'MNOPQR']);
  });

  it('keeps the start of a passage when previous lines lose spaces as they wrap', () => {
    const pager = new TranscriptPager();
    const history = [record('one uneven block')];
    const uneven = (_entry: TuiTranscriptRecord, width: number): StyledRow[] =>
      (width === 20
        ? ['a b c d e f', 'TARGET', 'tail', 'end']
        : ['a', 'b', 'c', 'd', 'e', 'f', 'TA', 'RG', 'ET', 'tail', 'end']
      ).map(text => [{ text, style: {} }]);
    const read = (width: number) => pager.rows(history, width, 2, uneven).map(row => row[0].text);
    expect(read(20)).toEqual(['tail', 'end']);
    pager.scroll(-1);
    expect(read(20)).toEqual(['TARGET', 'tail']);
    expect(read(4)).toEqual(['TA', 'RG']);
    expect(read(20)).toEqual(['TARGET', 'tail']);
  });

  it('does not detach the tail when scrolling above a short transcript', () => {
    const pager = new TranscriptPager();
    const history = [record('one'), record('two')];
    pager.scroll(-10);
    expect(display(pager, history)).toEqual(['one', 'two']);
    expect(pager.isFollowing).toBe(true);
    const continued = [...history, record('three'), record('four')];
    expect(display(pager, continued)).toEqual(['two', 'three', 'four']);
  });

  it('shows the exact first and last pages and skips records with no display rows', () => {
    const pager = new TranscriptPager();
    const history = [
      record('', 'empty1'),
      record('one'),
      record('two'),
      record('', 'empty2'),
      record('three'),
    ];
    pager.first();
    expect(display(pager, history, 40, 2)).toEqual(['one', 'two']);
    expect(pager.isFollowing).toBe(false);
    pager.last();
    expect(display(pager, history, 40, 2)).toEqual(['two', 'three']);
    expect(pager.isFollowing).toBe(true);
  });

  it('lays out only the records needed for the viewport when following long history', () => {
    const history = Array.from({ length: 10_000 }, (_, index) => record(String(index)));
    const pager = new TranscriptPager();
    const render = jest.fn(layout);
    expect(pager.rows(history, 40, 12, render)).toHaveLength(12);
    expect(render.mock.calls.map(([entry]) => entry.content)).toEqual([
      '9999',
      '9998',
      '9997',
      '9996',
      '9995',
      '9994',
      '9993',
      '9992',
      '9991',
      '9990',
      '9989',
      '9988',
    ]);
  });
});
