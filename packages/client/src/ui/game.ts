import { RANKS, type Rank } from '@bluff/rules';
import { sound } from '../audio/sound.js';
import { t } from '../i18n.js';
import { socket, store } from '../net.js';
import type { TableScene } from '../scene/table-scene.js';
import { SUIT_SYMBOL } from '../scene/cards.js';
import { cardFace, h, present, sortHand, type Screen } from './dom.js';
import { settingsButton } from './settings-panel.js';
import type { Feed, FeedItem } from './feed.js';

/** Cards per row in your hand before it wraps to a new row. */
const HAND_ROW = 8;
/** Pixels between the points checked along a sweep across the hand: well under a card's width. */
const SWEEP_STEP = 8;
/** Two presses on the same card within this many milliseconds are a double press. */
const DOUBLE_PRESS_MS = 400;

/** The in-game HUD: your hand, building a play (with stacking), the actions, and what just happened. */
export class GameScreen implements Screen {
  readonly el: HTMLElement;
  private readonly top = h('div', { class: 'hud-top' });
  private readonly log = h('ol', { class: 'log' });
  private readonly banner = h('div', { class: 'banner' });
  private readonly reveal = h('div', { class: 'reveal' });
  private readonly status = h('div', { class: 'status' });
  private readonly timerFill = h('div', { class: 'timer-fill' });
  private readonly timer = h('div', { class: 'timer' }, this.timerFill);
  private readonly staging = h('div', { class: 'staging' });
  private readonly ranks = h('div', { class: 'ranks' });
  private readonly actions = h('div', { class: 'actions' });
  private readonly hand = h('div', { class: 'hand' });
  private readonly over = h('div', { class: 'over hidden' });
  /** Shown while leaning in: how many cards the whole pool holds, and the play being inspected. */
  private readonly inspectInfo = h('div', { class: 'inspect-info hidden' });

  /** Selected card ids, in the order they will be played. */
  private selected: string[] = [];
  /** Hidden card id -> id of the visible card it is tucked under. */
  private readonly stacks = new Map<string, string>();
  private rank: Rank = 'A';
  private rankTouched = false;
  /** A card waiting for the player to pick what to hide it under. */
  private stackPick: string | null = null;
  private menuFor: string | null = null;
  /**
   * A press held on the hand: the card it began on, the cards it acts on there (that card, or all
   * of its rank for a double press), whether it is selecting cards or taking them back, and where
   * the pointer was last.
   */
  private sweep: { from: string; ids: string[]; select: boolean; x: number; y: number } | null = null;
  /** The last press on a hand card and what it did, to tell a double press from two single ones. */
  private lastPress: { id: string; at: number; select: boolean } | null = null;
  private wasMyTurn = false;
  private wasInspecting = false;
  private turnTotal = 30_000;
  private bannerTimer = 0;
  private revealTimer = 0;
  private readonly interval: number;
  private readonly offFeed: () => void;

  constructor(
    feed: Feed,
    private readonly scene: TableScene,
    private readonly closeResults: () => void,
  ) {
    this.el = h(
      'div',
      { class: 'game' },
      this.top,
      this.log,
      this.banner,
      this.reveal,
      h(
        'div',
        { class: 'bottom' },
        // Whose turn it is on top, then the actions, the rank, the cards you're building a play from, your hand.
        this.status,
        this.timer,
        this.actions,
        this.ranks,
        this.staging,
        this.hand,
      ),
      this.inspectInfo,
      this.over,
    );
    this.offFeed = feed.on((item) => this.onFeed(item));
    this.hand.addEventListener('pointerdown', this.onHandDown);
    this.hand.addEventListener('pointermove', this.onHandMove);
    this.hand.addEventListener('pointerup', this.onHandUp);
    this.hand.addEventListener('pointercancel', this.onHandUp);
    addEventListener('keydown', this.onKey);
    this.interval = window.setInterval(() => this.tick(), 100);
  }

  destroy(): void {
    this.offFeed();
    removeEventListener('keydown', this.onKey);
    clearInterval(this.interval);
    clearTimeout(this.bannerTimer);
    clearTimeout(this.revealTimer);
    this.el.remove();
  }

  // --- State ------------------------------------------------------------------

  private name(seat: number): string {
    const game = store.game;
    if (game && seat === game.view.seat) return t().you;
    return game?.seats[seat]?.name ?? '?';
  }

  /** The game's limits: 4 visible cards per deck (8 in x2 mode), and 1 hidden under each. */
  private get maxVisible(): number {
    return store.game?.view.maxVisible ?? 4;
  }

  private get maxHiddenPerVisible(): number {
    return store.game?.view.maxHiddenPerVisible ?? 1;
  }

  private get visibleIds(): string[] {
    return this.selected.filter((id) => !this.stacks.has(id));
  }

  private hiddenUnder(id: string): string[] {
    return [...this.stacks].filter(([, under]) => under === id).map(([hidden]) => hidden);
  }

  /** Selects cards, or takes them back. Does nothing if they are all already that way. */
  private setSelected(ids: readonly string[], select: boolean): void {
    const changing = ids.filter((id) => this.selected.includes(id) !== select);
    if (changing.length === 0) return;
    for (const id of changing) {
      if (select) this.selected.push(id);
      else this.drop(id);
    }
    this.stackPick = null;
    this.menuFor = null;
    sound.cardTap();
    this.update();
  }

  /** The hand card under a point on screen, if any. */
  private cardAt(x: number, y: number): string | undefined {
    const el = document.elementFromPoint(x, y)?.closest<HTMLElement>('.card');
    return el && this.hand.contains(el) ? el.dataset.id : undefined;
  }

  /** Every card in the hand of the same rank as this one, from either deck in x2 mode, in hand order. */
  private sameRank(id: string): string[] {
    const hand = store.game?.view.hand ?? [];
    const rank = hand.find((c) => c.id === id)?.rank;
    return sortHand(hand)
      .filter((c) => c.rank === rank)
      .map((c) => c.id);
  }

  // Pressing a card selects it (or takes it back); holding and sweeping does the same to every
  // card crossed. Pressing it twice quickly selects every card of its rank instead. The hand is
  // redrawn as it changes, so the hand itself keeps hold of the pointer.
  private readonly onHandDown = (e: PointerEvent): void => {
    const id = e.button === 0 ? this.cardAt(e.clientX, e.clientY) : undefined;
    if (!id) return;
    const last = this.lastPress;
    let ids = [id];
    let select = !this.selected.includes(id);
    if (last?.id === id && e.timeStamp - last.at < DOUBLE_PRESS_MS) {
      // The first press already flipped this card, so look at the others: the rank is taken back
      // only if all of it was selected to begin with, and selected in full otherwise.
      ids = this.sameRank(id);
      select = last.select || !ids.every((other) => other === id || this.selected.includes(other));
      this.lastPress = null;
    } else {
      this.lastPress = { id, at: e.timeStamp, select };
    }
    this.sweep = { from: id, ids, select, x: e.clientX, y: e.clientY };
    this.hand.setPointerCapture(e.pointerId);
    // A finger may be starting a scroll instead, so its first card waits until it lifts or moves on.
    if (e.pointerType !== 'touch') this.setSelected(ids, select);
  };

  private readonly onHandMove = (e: PointerEvent): void => {
    const sweep = this.sweep;
    if (!sweep) return;
    // Walk the path since the last event, so a fast sweep doesn't jump over cards.
    const dx = e.clientX - sweep.x;
    const dy = e.clientY - sweep.y;
    const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy) / SWEEP_STEP));
    for (let i = 1; i <= steps; i++) {
      const id = this.cardAt(sweep.x + (dx * i) / steps, sweep.y + (dy * i) / steps);
      if (!id || id === sweep.from) continue;
      this.lastPress = null; // a sweep is not half of a double press
      this.setSelected(sweep.ids, sweep.select);
      this.setSelected([id], sweep.select);
    }
    sweep.x = e.clientX;
    sweep.y = e.clientY;
  };

  private readonly onHandUp = (e: PointerEvent): void => {
    if (e.type === 'pointercancel') this.lastPress = null; // nor is a press that turned into a scroll
    else if (this.sweep) this.setSelected(this.sweep.ids, this.sweep.select);
    this.sweep = null;
  };

  private drop(id: string): void {
    this.selected = this.selected.filter((s) => s !== id);
    this.stacks.delete(id);
    for (const hidden of this.hiddenUnder(id)) this.stacks.delete(hidden);
  }

  update(): void {
    const game = store.game;
    if (!game) return;
    const v = game.view;

    // Forget cards that left the hand, and stacks that no longer make sense.
    const inHand = new Set(v.hand.map((c) => c.id));
    this.selected = this.selected.filter((id) => inHand.has(id));
    for (const [hidden, under] of this.stacks) {
      if (!inHand.has(hidden) || !inHand.has(under)) this.stacks.delete(hidden);
    }

    const myTurn = v.canPlay;
    if (myTurn && !this.wasMyTurn) {
      this.rankTouched = false;
      if (store.turnDeadline) this.turnTotal = Math.max(1000, store.turnDeadline - Date.now());
    }
    this.wasMyTurn = myTurn;

    if (v.roundRank) {
      this.rank = v.roundRank; // the round's starter chose it; everyone follows
    } else if (!this.rankTouched) {
      const counts = new Map<Rank, number>();
      for (const id of this.visibleIds) {
        const card = v.hand.find((c) => c.id === id);
        if (card) counts.set(card.rank, (counts.get(card.rank) ?? 0) + 1);
      }
      const best = [...counts].sort((a, b) => b[1] - a[1])[0];
      if (best) this.rank = best[0];
    }

    this.renderTop();
    this.renderStatus();
    this.renderStaging();
    this.renderRanks();
    this.renderActions();
    this.renderHand();
    this.renderInspectInfo();
    if (v.winner === null) this.over.classList.add('hidden');
  }

  private renderInspectInfo(): void {
    const v = store.game?.view;
    const show = !!v && this.scene.inspecting;
    this.inspectInfo.classList.toggle('hidden', !show);
    if (!show || !v) return;
    const n = v.poolCount;
    this.inspectInfo.replaceChildren(
      ...present(
        h('div', { class: 'inspect-count' }, String(n)),
        h('div', { class: 'inspect-label' }, t().inPool(n)),
        v.latest ? h('div', { class: 'inspect-latest' }, `${this.name(v.latest.player)}: "${t().claim(v.latest.count, v.latest.rank)}"`) : null,
      ),
    );
  }

  // --- Rendering --------------------------------------------------------------

  private renderTop(): void {
    const v = store.game!.view;
    const s = t();
    this.top.replaceChildren(...present(
      h('span', { title: s.poolHint }, `▣ ${v.poolCount}`),
      v.roundRank ? h('span', { class: 'latest', title: s.roundRankHint }, v.roundRank) : null,
      settingsButton(),
      h(
        'button',
        {
          class: 'tiny',
          title: s.leaveTable,
          onclick: () => {
            const playing = store.room?.status === 'playing';
            if (!playing || confirm(t().confirmLeave)) socket.emit('room:leave');
          },
        },
        '✕',
      ),
    ));
  }

  private renderStatus(): void {
    const v = store.game!.view;
    const s = t();
    let text: string;
    if (v.winner !== null) text = v.winner === v.seat ? s.youWon : s.wonStatus(this.name(v.winner));
    else if (this.stackPick) text = s.pickCover;
    else if (v.canPlay) text = v.canPass ? s.yourTurn : s.yourTurnMustPlay;
    else text = `${s.waitingFor(this.name(v.turn))}${v.canCall ? `  ${s.canCall}` : ''}`;
    this.status.textContent = text;
    this.status.classList.toggle('mine', v.canPlay);
  }

  private renderStaging(): void {
    const v = store.game!.view;
    const byId = new Map(v.hand.map((c) => [c.id, c]));
    const visible = this.visibleIds;
    if (this.selected.length === 0) {
      this.staging.replaceChildren();
      return;
    }

    const groups = visible.map((id) => {
      const card = byId.get(id)!;
      const hidden = this.hiddenUnder(id);
      const isTarget = this.stackPick !== null && this.stackPick !== id && hidden.length < this.maxHiddenPerVisible;
      const menu = this.menuFor === id ? this.menuForVisible(id, visible) : hidden.includes(this.menuFor ?? '') ? this.menuForHidden(this.menuFor!) : null;
      return h(
        'div',
        { class: 'staged' },
        ...hidden.map((hid) =>
          cardFace(byId.get(hid)!, {
            class: 'tucked',
            title: t().hiddenUnder,
            onclick: (e: Event) => {
              e.stopPropagation();
              this.menuFor = this.menuFor === hid ? null : hid;
              this.update();
            },
          }),
        ),
        cardFace(card, {
          class: `top${isTarget ? ' target' : ''}${this.stackPick === id ? ' picking' : ''}`,
          onclick: () => {
            if (this.stackPick && isTarget) {
              this.stacks.set(this.stackPick, id);
              this.stackPick = null;
            } else {
              this.stackPick = null;
              this.menuFor = this.menuFor === id ? null : id;
            }
            this.update();
          },
        }),
        menu,
      );
    });

    // Only speak up when the play can't be sent; otherwise the staged cards say it all.
    this.staging.replaceChildren(
      ...present(
        h('div', { class: 'staged-row' }, ...groups),
        visible.length > this.maxVisible
          ? h('div', { class: 'staging-note warn' }, t().tooManyVisible(this.maxVisible))
          : null,
      ),
    );
  }

  private menuForVisible(id: string, visible: string[]): HTMLElement {
    const hidden = this.hiddenUnder(id);
    const canHide =
      hidden.length === 0 &&
      visible.some((other) => other !== id && this.hiddenUnder(other).length < this.maxHiddenPerVisible);
    const byId = new Map(store.game!.view.hand.map((c) => [c.id, c]));
    return h(
      'div',
      { class: 'menu' },
      canHide
        ? h('button', { onclick: (e: Event) => this.menuAction(e, () => (this.stackPick = id)) }, t().stackUnder)
        : null,
      // The card(s) hidden under this one can be pulled back out from here too.
      ...hidden.map((hid) => {
        const c = byId.get(hid);
        return h(
          'button',
          { onclick: (e: Event) => this.menuAction(e, () => this.stacks.delete(hid)) },
          t().unstackCard(c && `${c.rank}${SUIT_SYMBOL[c.suit]}`),
        );
      }),
      h('button', { onclick: (e: Event) => this.menuAction(e, () => this.drop(id)) }, t().takeBack),
    );
  }

  private menuForHidden(id: string): HTMLElement {
    return h(
      'div',
      { class: 'menu' },
      h('button', { onclick: (e: Event) => this.menuAction(e, () => this.stacks.delete(id)) }, t().unstack),
      h('button', { onclick: (e: Event) => this.menuAction(e, () => this.drop(id)) }, t().takeBack),
    );
  }

  private menuAction(e: Event, fn: () => void): void {
    e.stopPropagation();
    this.menuFor = null;
    fn();
    this.update();
  }

  private renderRanks(): void {
    const locked = store.game!.view.roundRank;
    this.ranks.replaceChildren(
      h('span', { class: 'ranks-label' }, locked ? t().roundIs(locked) : t().setRank),
      ...RANKS.map((r) =>
        h(
          'button',
          {
            class: `rank-btn${r === this.rank ? ' active' : ''}`,
            disabled: !!locked && r !== locked,
            onclick: () => {
              this.rank = r;
              this.rankTouched = true;
              this.update();
            },
          },
          r,
        ),
      ),
    );
  }

  private renderActions(): void {
    const v = store.game!.view;
    const visible = this.visibleIds.length;
    const canSend = v.canPlay && visible >= 1 && visible <= this.maxVisible && !this.stackPick;
    const latest = v.latest;
    const s = t();
    this.actions.replaceChildren(...present(
      h(
        'button',
        { class: 'primary', disabled: !canSend, onclick: () => this.play(), title: 'Enter' },
        visible ? s.play(s.claim(visible, this.rank)) : s.chooseCards,
      ),
      this.selected.length > 0
        ? h('button', { class: 'quiet', onclick: () => this.clearSelection(), title: 'Delete' }, s.clear)
        : null,
      v.canPass ? h('button', { onclick: () => socket.emit('turn:pass'), title: 'P' }, s.pass) : null,
      // While leaning in, Inspect becomes the way back.
      this.scene.inspecting
        ? h('button', { class: 'active', onclick: () => this.toggleInspect(), title: s.sitBackKeys }, s.sitBack)
        : v.canInspect
          ? h('button', { onclick: () => this.toggleInspect(), title: 'I' }, s.inspect)
          : null,
      v.canCall && latest
        ? h(
            'button',
            { class: 'danger', onclick: () => socket.emit('turn:callBluff'), title: 'B' },
            s.callBluff(this.name(latest.player), s.claim(latest.count, latest.rank)),
          )
        : null,
    ));
  }

  /** Rows of up to 8 cards. Each row tucks over the one above, leaving its corners readable. */
  private renderHand(): void {
    const cards = sortHand(store.game!.view.hand);
    const rows: (typeof cards)[] = [];
    for (let i = 0; i < cards.length; i += HAND_ROW) rows.push(cards.slice(i, i + HAND_ROW));
    const scrollTop = this.hand.scrollTop;
    this.hand.replaceChildren(
      ...rows.map((row) =>
        h(
          'div',
          { class: 'hand-row' },
          ...row.map((card) =>
            cardFace(card, {
              class: this.selected.includes(card.id) ? 'selected' : '',
              'data-id': card.id,
            }),
          ),
        ),
      ),
    );
    this.hand.scrollTop = scrollTop;
  }

  /** Deselects every card, including any stacks set up between them. */
  private clearSelection(): void {
    this.selected = [];
    this.stacks.clear();
    this.stackPick = null;
    this.menuFor = null;
    this.update();
  }

  private play(): void {
    const v = store.game?.view;
    const visible = this.visibleIds.length;
    if (!v?.canPlay || visible < 1 || visible > this.maxVisible || this.stackPick) return;
    socket.emit('turn:play', {
      cardIds: [...this.selected],
      stacks: [...this.stacks].map(([hidden, under]) => ({ hidden, under })),
      rank: this.rank,
    });
  }

  private toggleInspect(): void {
    if (this.scene.inspecting) this.scene.endInspect();
    else if (store.game?.view.canInspect) socket.emit('turn:inspect');
  }

  private tick(): void {
    // The scene can end an inspection by itself (a new play, a call); keep the button in step.
    if (this.scene.inspecting !== this.wasInspecting) {
      this.wasInspecting = this.scene.inspecting;
      this.renderActions();
      this.renderInspectInfo();
    }
    const v = store.game?.view;
    const deadline = store.turnDeadline;
    const show = !!v?.canPlay && deadline !== null;
    this.timer.classList.toggle('hidden', !show);
    if (show) {
      const left = Math.max(0, deadline - Date.now());
      this.timerFill.style.width = `${Math.min(100, (left / this.turnTotal) * 100)}%`;
      this.timerFill.classList.toggle('low', left < 8000);
    }
  }

  // --- Feed -------------------------------------------------------------------

  private onFeed(item: FeedItem): void {
    switch (item.kind) {
      case 'log':
        // Each line fades out on its own; hovering the log brings the recent ones back.
        this.log.append(h('li', {}, item.text));
        while (this.log.children.length > 8) this.log.firstElementChild!.remove();
        return;
      case 'banner':
        this.showBanner(item.text);
        return;
      case 'reveal': {
        // Just the verdict and the cards; the log has the full story. Off-rank cards are outlined,
        // and a "+N" chip marks cards that were stacked out of sight.
        const m = item.msg;
        const hidden = m.cards.length - m.announcedCount;
        this.reveal.replaceChildren(
          h('h3', { class: m.wasBluff ? 'caught' : 'honest' }, m.wasBluff ? t().caught : t().falseAlarm),
          h(
            'div',
            { class: 'reveal-cards' },
            ...m.cards.map((c) => cardFace(c, { class: c.rank === m.announcedRank ? '' : 'off' })),
            hidden > 0 ? h('span', { class: 'stacked-chip', title: t().stackedHint(hidden) }, `+${hidden}`) : null,
          ),
        );
        // Let the cards flip on the table first, then show the verdict.
        clearTimeout(this.revealTimer);
        this.reveal.classList.remove('show');
        this.revealTimer = window.setTimeout(() => {
          this.reveal.classList.add('show');
          this.revealTimer = window.setTimeout(() => this.reveal.classList.remove('show'), 4500);
        }, 1500);
        return;
      }
      case 'over': {
        const me = store.game?.view.seat;
        this.over.replaceChildren(
          h(
            'div',
            { class: 'panel' },
            h('h2', {}, item.winner === me ? t().youWon : t().won(this.name(item.winner))),
            h('p', { class: 'muted' }, t().handEmpty),
            h('button', { class: 'primary', onclick: () => this.closeResults() }, t().backToTable),
          ),
        );
        window.setTimeout(() => this.over.classList.remove('hidden'), 1500);
        return;
      }
      case 'toast':
        return;
    }
  }

  private showBanner(text: string): void {
    this.banner.textContent = text;
    this.banner.classList.add('show');
    clearTimeout(this.bannerTimer);
    this.bannerTimer = window.setTimeout(() => this.banner.classList.remove('show'), 2800);
  }

  private readonly onKey = (e: KeyboardEvent): void => {
    if (e.target instanceof HTMLInputElement) return;
    const v = store.game?.view;
    if (!v) return;
    if (e.key === 'Escape') {
      this.stackPick = null;
      this.menuFor = null;
      this.scene.endInspect();
      this.update();
    } else if (e.key === 'Enter') this.play();
    else if (e.key === 'Delete' || e.key === 'Backspace') this.clearSelection();
    else if (e.key === 'p' && v.canPass) socket.emit('turn:pass');
    else if (e.key === 'b' && v.canCall) socket.emit('turn:callBluff');
    else if (e.key === 'i') this.toggleInspect();
  };
}
