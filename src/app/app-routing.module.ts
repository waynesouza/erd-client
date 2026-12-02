import { NgModule } from '@angular/core';
import { RouterModule, Routes } from '@angular/router';
import { LoginComponent } from './component/login/login.component';
import { DiagramComponent } from './diagram/diagram.component';
import { AuthGuard } from './guards/auth.guard';

const routes: Routes = [
  { path: '', redirectTo: '/diagram', pathMatch: 'full' },
  { path: 'login', component: LoginComponent },
  { path: 'diagram', component: DiagramComponent, canActivate: [AuthGuard] },
  // Redirects are not chained, so this one cannot lean on the empty path.
  { path: '**', redirectTo: '/diagram' }
];

@NgModule({
  imports: [RouterModule.forRoot(routes)],
  exports: [RouterModule]
})
export class AppRoutingModule { }
