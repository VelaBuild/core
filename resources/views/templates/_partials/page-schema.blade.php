{{-- The schema.org objects of a page; the homepage also names the company. Angle brackets are escaped, so nothing in them can end the script. --}}
@if(isset($page) && $page instanceof \VelaBuild\Core\Models\Page && ($pageObjects = \VelaBuild\Core\Helpers\MetaTagsHelper::pageObjects($page)) !== [])
    <script type="application/ld+json">{!! \VelaBuild\Core\Helpers\MetaTagsHelper::pageSchema($pageObjects) !!}</script>
@endif
