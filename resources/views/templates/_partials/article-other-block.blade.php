{{--
    Every kind of article block a template has no case for: tables, quotes, code, dividers.

    A template that only knows paragraphs, headings, lists and pictures left out the rest without
    a word: seven articles lost their price tables. So the look here depends on no style file.

    Expects: $block
--}}
@switch($block['type'] ?? '')
    @case('table')
        @php
            $otherRows = is_array($block['data']['content'] ?? null) ? array_values($block['data']['content']) : [];
            $otherHead = !empty($block['data']['withHeadings']) ? (array) array_shift($otherRows) : [];
            $otherCell = 'padding:.6rem .8rem;border:1px solid rgba(128,128,128,.4);text-align:left;vertical-align:top;';
        @endphp
        @if($otherHead || $otherRows)
            <div class="table-scroll" style="overflow-x:auto;margin:1.5rem 0;">
                <table style="width:100%;border-collapse:collapse;font-size:.95em;">
                    @if($otherHead)
                        <thead><tr style="background:rgba(128,128,128,.12);">
                            @foreach($otherHead as $cell)<th style="{{ $otherCell }}font-weight:600;">{!! $cell !!}</th>@endforeach
                        </tr></thead>
                    @endif
                    <tbody>
                        @foreach($otherRows as $row)
                            <tr>@foreach((array) $row as $cell)<td style="{{ $otherCell }}">{!! $cell !!}</td>@endforeach</tr>
                        @endforeach
                    </tbody>
                </table>
            </div>
        @endif
        @break

    @case('quote')
        <blockquote style="margin:1.5rem 0;padding-left:1rem;border-left:3px solid rgba(128,128,128,.4);">
            <p>{!! renderMarkdown($block['data']['text'] ?? '') !!}</p>
            @if(!empty($block['data']['caption']))
                <cite>{{ $block['data']['caption'] }}</cite>
            @endif
        </blockquote>
        @break

    @case('code')
        <pre style="overflow-x:auto;margin:1.5rem 0;padding:1rem;background:rgba(128,128,128,.12);"><code>{{ $block['data']['code'] ?? '' }}</code></pre>
        @break

    @case('delimiter')
        <hr style="margin:2rem 0;border:0;border-top:1px solid rgba(128,128,128,.4);">
        @break

    @default
        @if(isset($block['data']['text']) && is_string($block['data']['text']))
            <p class="mb-4 leading-relaxed">{{ $block['data']['text'] }}</p>
        @endif
@endswitch
