<script lang="ts">
  interface Props {
    /** Whether the section this glyph labels is expanded; the glyph turns to point down. */
    open: boolean;
    class?: string;
  }

  let { open, class: klass = '' }: Props = $props();
</script>

<span
  class="inline-block transition-transform {open ? 'rotate-90' : ''} {klass}"
  data-testid="disclosure-glyph"
  aria-hidden="true"
>▸</span>
