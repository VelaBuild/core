    {{-- What a shared link shows follows the page's own title and description unless the page sets its own. --}}
    @php
        $shareTitle = new \Illuminate\Support\HtmlString(trim($__env->yieldContent('og_title')) ?: trim($__env->yieldContent('title', config('app.name', 'Vela CMS'))));
        $shareText = new \Illuminate\Support\HtmlString(trim($__env->yieldContent('og_description')) ?: trim($__env->yieldContent('description', config('vela.site.description') ?: config('vela.site.tagline', ''))));
    @endphp
    <!-- Open Graph Meta Tags -->
    <meta property="og:type" content="@yield('og_type', 'website')">
    <meta property="og:title" content="{{ $shareTitle }}">
    <meta property="og:description" content="{{ $shareText }}">
    <meta property="og:url" content="@yield('og_url', $metaTags['canonical_url'] ?? $canonicalUrl ?? request()->url())">
    <meta property="og:site_name" content="{{ config('app.name', 'Vela CMS') }}">
    <meta property="og:locale" content="{{ str_replace('_', '-', app()->getLocale()) }}">
    <meta property="og:image" content="@yield('og_image', asset('images/hero-image.jpg'))">
    <meta property="og:image:width" content="@yield('og_image_width', '1200')">
    <meta property="og:image:height" content="@yield('og_image_height', '630')">
    <meta property="og:image:alt" content="@yield('og_image_alt', config('app.name', 'Vela CMS'))">

    <!-- Twitter Card Meta Tags -->
    <meta name="twitter:card" content="summary_large_image">
    <meta name="twitter:title" content="@yield('twitter_title', $shareTitle)">
    <meta name="twitter:description" content="@yield('twitter_description', $shareText)">
    <meta name="twitter:image" content="@yield('twitter_image', asset('images/hero-image.jpg'))">
    <meta name="twitter:image:alt" content="@yield('twitter_image_alt', config('app.name', 'Vela CMS'))">
    @include('vela::templates._partials.article-schema')
    @include('vela::templates._partials.page-schema')
