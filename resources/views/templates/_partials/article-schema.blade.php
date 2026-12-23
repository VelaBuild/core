{{-- What search engines and AI assistants read about an article. A template that
     writes its own structured data into the head keeps it, and gets no second one. --}}
@if(isset($post, $metaTags['article_published_time']) && $post instanceof \VelaBuild\Core\Models\Content && !str_contains($__env->yieldPushContent('head'), 'ld+json'))
    <script type="application/ld+json">{!! \VelaBuild\Core\Helpers\MetaTagsHelper::articleSchema($post, $metaTags) !!}</script>
@endif
