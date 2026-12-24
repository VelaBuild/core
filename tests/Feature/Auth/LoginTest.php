<?php

namespace VelaBuild\Core\Tests\Feature\Auth;

use VelaBuild\Core\Models\VelaUser;
use VelaBuild\Core\Tests\TestCase;
use Illuminate\Support\Facades\Hash;

class LoginTest extends TestCase
{
    public function test_login_page_renders(): void
    {
        $response = $this->get('/vela/login');
        $response->assertStatus(200);
        // A search for the business must find its website, not its sign-in page.
        $response->assertSee('<meta name="robots" content="noindex, nofollow">', false);
    }

    public function test_login_page_redirects_signed_in_user_to_admin(): void
    {
        $user = VelaUser::factory()->create();
        $this->actingAs($user, 'vela');

        $response = $this->get('/vela/login');

        $response->assertRedirect(route('vela.admin.home'));
    }

    public function test_user_can_login_with_valid_credentials(): void
    {
        $user = VelaUser::factory()->create([
            'password' => Hash::make('password123'),
            'two_factor' => false,
        ]);

        $response = $this->post('/vela/login', [
            'email' => $user->email,
            'password' => 'password123',
        ]);

        $response->assertRedirect(route('vela.admin.home'));
        $this->assertAuthenticatedAs($user, 'vela');
    }

    public function test_user_cannot_login_with_invalid_credentials(): void
    {
        $user = VelaUser::factory()->create([
            'password' => Hash::make('correctpassword'),
        ]);

        $response = $this->post('/vela/login', [
            'email' => $user->email,
            'password' => 'wrongpassword',
        ]);

        $response->assertSessionHasErrors();
        $this->assertGuest('vela');
    }

    public function test_user_can_logout(): void
    {
        $user = VelaUser::factory()->create();
        $this->actingAs($user, 'vela');

        $response = $this->post('/vela/logout');

        $response->assertRedirect(route('vela.auth.login'));
        $this->assertGuest('vela');
    }
}
