import { TestBed } from '@angular/core/testing';
import { RouterTestingModule } from '@angular/router/testing';
import { Router } from '@angular/router';
import { AppRoutingModule } from './app-routing.module';
import { AuthGuard } from './guards/auth.guard';

describe('AppRoutingModule', () => {
  let router: Router;

  beforeEach(() => {
    TestBed.configureTestingModule({
      // RouterTestingModule comes last so its in-memory location is the one used.
      imports: [AppRoutingModule, RouterTestingModule],
      providers: [{ provide: AuthGuard, useValue: { canActivate: () => true } }]
    });
    router = TestBed.inject(Router);
  });

  it('should open the diagram on the empty path', async () => {
    await router.navigateByUrl('/');

    expect(router.url).toBe('/diagram');
  });

  ['/register', '/unknown/path'].forEach(url => {
    it(`should redirect ${url}, which has no route, to the diagram`, async () => {
      await router.navigateByUrl(url);

      expect(router.url).toBe('/diagram');
    });
  });
});
