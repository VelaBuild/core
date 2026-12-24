{{-- The schema.org objects stored with a page. Angle brackets are escaped, so nothing in them can end the script. --}}
@if(isset($page) && $page instanceof \VelaBuild\Core\Models\Page && is_array($page->structured_data) && $page->structured_data !== [])
    <script type="application/ld+json">{!! \VelaBuild\Core\Helpers\MetaTagsHelper::pageSchema($page->structured_data) !!}</script>
@endif
